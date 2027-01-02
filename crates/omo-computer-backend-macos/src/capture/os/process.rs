//! Per-process reads: the start time from `proc_pidinfo` and the bundle id of the
//! application containing the executable.

use std::ffi::{c_void, CStr};
use std::path::{Path, PathBuf};

use super::cf::{self, CfRef, Owned};

/// The process start in microseconds since the epoch; `None` when the process is gone.
pub fn start(pid: u32) -> Option<u64> {
    let pid = i32::try_from(pid).ok()?;
    // SAFETY: proc_bsdinfo is plain integer and byte-array data; all-zero is a valid value.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = i32::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).ok()?;
    // SAFETY: `info` is a proc_bsdinfo of `size` bytes.
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            (&raw mut info).cast::<c_void>(),
            size,
        )
    };
    (read == size).then(|| info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
}

/// The executable path of `pid`.
pub fn path(pid: u32) -> Option<PathBuf> {
    let pid = i32::try_from(pid).ok()?;
    let mut buffer = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let size = u32::try_from(buffer.len()).ok()?;
    // SAFETY: the buffer holds `size` bytes.
    let length = unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), size) };
    let length = usize::try_from(length).ok().filter(|l| *l > 0)?;
    buffer.truncate(length);
    String::from_utf8(buffer).ok().map(PathBuf::from)
}

/// `CFBundleIdentifier` of the outermost `.app` holding `pid`'s executable.
pub fn bundle_id(pid: u32) -> Option<String> {
    let executable = path(pid)?;
    let app = executable
        .ancestors()
        .filter(|p| p.extension().is_some_and(|e| e == "app"))
        .last()?;
    identifier(app)
}

fn identifier(app: &Path) -> Option<String> {
    identifier_of(&open(app)?)
}

fn identifier_of(bundle: &Owned) -> Option<String> {
    // SAFETY: `bundle` is a valid CFBundle; the identifier is not owned (Get rule).
    cf::string(unsafe { cf::CFBundleGetIdentifier(bundle.get()) })
}

fn open(app: &Path) -> Option<Owned> {
    let url = path_url(app)?;
    // SAFETY: `url` is a valid CFURL.
    Owned::new(unsafe { cf::CFBundleCreate(std::ptr::null(), url.get()) })
}

/// The bundle id of the application at `app` and its main executable.
pub fn application(app: &Path) -> Option<(String, PathBuf)> {
    let bundle = open(app)?;
    // SAFETY: `bundle` is a valid CFBundle; the result is a +1 CFURL or null.
    let executable = Owned::new(unsafe { cf::CFBundleCopyExecutableURL(bundle.get()) })?;
    Some((identifier_of(&bundle)?, url_path(executable.get())?))
}

/// The CFURL of a directory.
pub fn path_url(path: &Path) -> Option<Owned> {
    let bytes = path.as_os_str().as_encoded_bytes();
    let length = isize::try_from(bytes.len()).ok()?;
    // SAFETY: `bytes` is a path of `length` bytes; the default allocator.
    Owned::new(unsafe {
        cf::CFURLCreateFromFileSystemRepresentation(std::ptr::null(), bytes.as_ptr(), length, true)
    })
}

/// The name the user sees for the application at `path`, in their language.
pub fn shown_name(path: &Path) -> Option<String> {
    let url = path_url(path)?;
    let mut name: CfRef = std::ptr::null();
    // SAFETY: a live CFURL and a constant key; a success writes a +1 value, and no error is asked for.
    let is_read = unsafe {
        cf::CFURLCopyResourcePropertyForKey(
            url.get(),
            cf::kCFURLLocalizedNameKey,
            &raw mut name,
            std::ptr::null_mut(),
        )
    };
    let name = Owned::new(name).filter(|_| is_read)?;
    let name = cf::string(name.get())?;
    // Finder shows the extension when the user asked it to.
    Some(name.strip_suffix(".app").unwrap_or(&name).to_owned())
}

/// The absolute path a live CFURL names.
pub fn url_path(url: CfRef) -> Option<PathBuf> {
    let mut buffer = [0u8; libc::PATH_MAX as usize];
    let size = isize::try_from(buffer.len()).ok()?;
    // SAFETY: `url` is a live CFURL and the buffer holds `size` bytes.
    let is_written =
        unsafe { cf::CFURLGetFileSystemRepresentation(url, true, buffer.as_mut_ptr(), size) };
    let path = CStr::from_bytes_until_nul(&buffer).ok()?.to_str().ok()?;
    is_written.then(|| PathBuf::from(path))
}

/// The engine owns its capture and presence helpers as direct children. Never
/// cache a numeric PID across snapshots: a restart can free it for another app.
pub fn children() -> Option<std::collections::BTreeSet<u32>> {
    let mut pids = [0_i32; 256];
    let size = i32::try_from(std::mem::size_of_val(&pids)).ok()?;
    let parent = i32::try_from(std::process::id()).ok()?;
    // SAFETY: the buffer holds `size` writable bytes of aligned pid_t values.
    let count = unsafe { libc::proc_listchildpids(parent, pids.as_mut_ptr().cast(), size) };
    if count < 0 || pids.last() != Some(&0) {
        return None;
    }
    Some(
        pids.into_iter()
            .filter(|pid| *pid > 0)
            .map(i32::unsigned_abs)
            .collect(),
    )
}
