//! File operations that stay inside one folder (omo#16293).
//!
//! A relative link inside the root is followed as long as it stays inside. A path that leads out is refused, and nothing is
//! created or changed. An absolute link, which includes every Windows junction, counts as leading out wherever it points.

mod cli;

pub use cli::main_with;

use cap_std::ambient_authority;
use cap_std::fs::Dir;
use std::ffi::OsStr;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};

/// One change, with paths relative to the root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Operation {
    /// Creates the folder and every missing one above it.
    Mkdir(PathBuf),
    /// Replaces the file's content with `input`, creating the file and missing folders.
    Write(PathBuf),
    /// Renames a file or folder, creating missing folders above the new name. An existing destination is an error.
    Move(PathBuf, PathBuf),
    /// Removes one file, or a link itself.
    Remove(PathBuf),
    /// Removes a folder with everything in it. Links in it are removed, not followed.
    RemoveTree(PathBuf),
}

#[derive(Debug)]
pub enum Failure {
    /// The path leads out of the root. Nothing was changed.
    OutsideRoot(PathBuf),
    /// The root itself cannot be opened as a folder.
    Root(io::Error),
    Io(io::Error),
}

impl Failure {
    /// The stable name callers match on.
    pub fn code(&self) -> &'static str {
        match self {
            Self::OutsideRoot(_) => "outside_root",
            Self::Root(_) => "root_unavailable",
            Self::Io(error) => match error.kind() {
                io::ErrorKind::NotFound => "not_found",
                io::ErrorKind::AlreadyExists => "already_exists",
                _ => "io",
            },
        }
    }

    /// The operating system's number for the failure, where it has one.
    pub fn os_error(&self) -> Option<i32> {
        match self {
            Self::OutsideRoot(_) => None,
            Self::Root(error) | Self::Io(error) => error.raw_os_error(),
        }
    }

    pub fn detail(&self) -> String {
        match self {
            Self::OutsideRoot(path) => format!("{} is not inside the folder", path.display()),
            Self::Root(error) => format!("the folder cannot be opened: {error}"),
            Self::Io(error) => error.to_string(),
        }
    }
}

/// Runs `operation` below `root`. `input` is read only by `Write`, and only once the path is known to be inside.
pub fn run(root: &Path, operation: &Operation, input: &mut dyn Read) -> Result<(), Failure> {
    let dir = Dir::open_ambient_dir(root, ambient_authority()).map_err(Failure::Root)?;
    match operation {
        Operation::Mkdir(path) => {
            named(path)?;
            create_folders(&dir, path)
        }
        Operation::Write(path) => {
            named(path)?;
            create_parents(&dir, path)?;
            let mut file = dir.create(path).map_err(at(path))?;
            io::copy(input, &mut file).map_err(Failure::Io)?;
            Ok(())
        }
        Operation::Move(from, to) => {
            named(from)?;
            named(to)?;
            // Read first, so a missing source creates no folders for its destination.
            dir.symlink_metadata(from).map_err(at(from))?;
            create_parents(&dir, to)?;
            if dir.symlink_metadata(to).is_ok() && !same_entry(&dir, from, to) {
                return Err(Failure::Io(io::ErrorKind::AlreadyExists.into()));
            }
            dir.rename(from, &dir, to).map_err(at(to))
        }
        Operation::Remove(path) => {
            named(path)?;
            match dir.remove_file(path) {
                // Windows removes a link to a folder the way it removes a folder.
                Err(_)
                    if cfg!(windows)
                        && dir
                            .symlink_metadata(path)
                            .is_ok_and(|entry| entry.is_symlink()) =>
                {
                    dir.remove_dir(path).map_err(at(path))
                }
                result => result.map_err(at(path)),
            }
        }
        Operation::RemoveTree(path) => {
            named(path)?;
            dir.remove_dir_all(path).map_err(at(path))
        }
    }
}

/// Refuses what names the root itself or is not relative: no operation here may act on the root.
fn named(path: &Path) -> Result<(), Failure> {
    let relative = path.components().all(|part| {
        matches!(
            part,
            Component::Normal(_) | Component::CurDir | Component::ParentDir
        )
    });
    let names_something = path
        .components()
        .any(|part| matches!(part, Component::Normal(_)));
    // `a/..` is the root under another name; memory never writes such a path.
    let climbs = path.components().any(|part| part == Component::ParentDir);
    if relative && names_something && !climbs {
        Ok(())
    } else {
        Err(Failure::OutsideRoot(path.to_path_buf()))
    }
}

fn create_parents(dir: &Dir, path: &Path) -> Result<(), Failure> {
    match path.parent() {
        Some(parent) if parent != Path::new("") => create_folders(dir, parent),
        _ => Ok(()),
    }
}

fn create_folders(dir: &Dir, path: &Path) -> Result<(), Failure> {
    let error = match dir.create_dir_all(path) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    // A link that leads out stands in the way as an existing name. Nothing was created; say why.
    for part in path.ancestors().filter(|part| *part != Path::new("")) {
        if let Err(Failure::OutsideRoot(_)) = dir.metadata(part).map_err(at(part)) {
            return Err(Failure::OutsideRoot(path.to_path_buf()));
        }
    }
    Err(at(path)(error))
}

/// A rename that changes only the case of a name finds its own source on a disk that ignores case.
fn same_entry(dir: &Dir, from: &Path, to: &Path) -> bool {
    let lower = |name: Option<&OsStr>| name.map(|name| name.to_string_lossy().to_lowercase());
    if from.parent() != to.parent() || lower(from.file_name()) != lower(to.file_name()) {
        return false;
    }
    let parent = from
        .parent()
        .filter(|parent| *parent != Path::new(""))
        .unwrap_or(Path::new("."));
    let Ok(entries) = dir.read_dir(parent) else {
        return false;
    };
    // Two entries: the names differ on this disk, so the destination is a file of its own.
    !entries
        .flatten()
        .any(|entry| Some(entry.file_name().as_os_str()) == to.file_name())
}

/// cap-std reports a path that leads out as a refusal of its own, without a code of the operating system.
fn at(path: &Path) -> impl FnOnce(io::Error) -> Failure + '_ {
    move |error| {
        if error.kind() == io::ErrorKind::PermissionDenied && error.raw_os_error().is_none() {
            Failure::OutsideRoot(path.to_path_buf())
        } else {
            Failure::Io(error)
        }
    }
}
