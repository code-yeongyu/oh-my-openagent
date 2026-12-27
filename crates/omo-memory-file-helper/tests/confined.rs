//! The operations against real folders and links, in-process and through the program (omo#16293).

mod support;

use omo_memory_file_helper::{run, Failure, Operation};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use support::{helper, link_dir, link_file, Scratch};

fn write(root: &Path, path: &str, text: &str) -> Result<(), Failure> {
    let operation = Operation::Write(path.into(), text.len() as u64);
    run(root, &operation, &mut text.as_bytes())
}

fn code(result: Result<(), Failure>) -> &'static str {
    result.err().map_or("ok", |failure| failure.code())
}

#[test]
fn writes_create_missing_folders_and_replace_the_whole_file() {
    let scratch = Scratch::new();
    assert_eq!(
        code(write(
            &scratch.root,
            "people/kim/notes.md",
            "a long first text"
        )),
        "ok"
    );
    assert_eq!(
        code(write(&scratch.root, "people/kim/notes.md", "short")),
        "ok"
    );
    assert_eq!(
        fs::read_to_string(scratch.root.join("people/kim/notes.md")).unwrap(),
        "short"
    );
}

#[test]
fn a_write_gives_the_name_a_file_of_its_own() {
    let scratch = Scratch::new();
    let (note, other) = (scratch.root.join("note.md"), scratch.base.join("other.md"));
    fs::write(&other, "other").unwrap();
    fs::hard_link(&other, &note).unwrap();
    assert_eq!(code(write(&scratch.root, "note.md", "note")), "ok");
    assert_eq!(fs::read_to_string(&note).unwrap(), "note");
    assert_eq!(fs::read_to_string(&other).unwrap(), "other");
}

#[test]
fn a_text_that_ends_early_leaves_everything_as_it_was() {
    let scratch = Scratch::new();
    write(&scratch.root, "note.md", "the whole old text").unwrap();
    for path in ["note.md", "new.md"] {
        let operation = Operation::Write(path.into(), 100);
        assert_eq!(
            code(run(&scratch.root, &operation, &mut &b"half"[..])),
            "incomplete"
        );
    }
    let names: Vec<_> = fs::read_dir(&scratch.root)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(names, ["note.md"]);
    assert_eq!(
        fs::read_to_string(scratch.root.join("note.md")).unwrap(),
        "the whole old text"
    );
}

#[cfg(unix)]
#[test]
fn a_script_stays_executable_and_a_protected_file_stays_protected() {
    use std::os::unix::fs::PermissionsExt;
    let scratch = Scratch::new();
    let script = scratch.root.join("run.sh");
    fs::write(&script, "old").unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(code(write(&scratch.root, "run.sh", "new")), "ok");
    assert_eq!(
        fs::metadata(&script).unwrap().permissions().mode() & 0o777,
        0o700
    );
    fs::set_permissions(&script, fs::Permissions::from_mode(0o400)).unwrap();
    assert_eq!(code(write(&scratch.root, "run.sh", "changed")), "io");
    assert_eq!(fs::read_to_string(&script).unwrap(), "new");
}

#[cfg(unix)]
#[test]
fn a_write_to_a_named_pipe_is_refused_and_ends() {
    use std::os::unix::fs::FileTypeExt;
    let scratch = Scratch::new();
    let pipe = scratch.root.join("pipe.md");
    let made = std::process::Command::new("mkfifo").arg(&pipe).status();
    assert!(made.unwrap().success());
    let is_pipe = || fs::symlink_metadata(&pipe).unwrap().file_type().is_fifo();

    // Without a reader, and with one that would take the text.
    assert_eq!(code(write(&scratch.root, "pipe.md", "text")), "io");
    let reader = fs::OpenOptions::new().read(true).write(true).open(&pipe);
    assert_eq!(code(write(&scratch.root, "pipe.md", "text")), "io");
    drop(reader);
    assert!(is_pipe());
    assert_eq!(fs::read_dir(&scratch.root).unwrap().count(), 1);
}

#[test]
fn a_path_that_leads_out_changes_nothing() {
    let scratch = Scratch::new();
    fs::write(scratch.outside.join("kept.md"), "kept").unwrap();
    let absolute = scratch.outside.join("kept.md");
    for path in [
        "../outside/kept.md",
        "a/../../outside/kept.md",
        "..",
        ".",
        "",
        "a/..",
        absolute.to_str().unwrap(),
    ] {
        for operation in [
            Operation::Mkdir(path.into()),
            Operation::Write(path.into(), 7),
            Operation::Remove(path.into()),
            Operation::RemoveTree(path.into()),
            Operation::Move(path.into(), "stolen.md".into()),
        ] {
            let result = run(&scratch.root, &operation, &mut &b"changed"[..]);
            assert_eq!(code(result), "outside_root", "{operation:?}");
        }
    }
    assert_eq!(scratch.outside_files(), ["kept.md"]);
    assert_eq!(
        fs::read_to_string(scratch.outside.join("kept.md")).unwrap(),
        "kept"
    );
    assert_eq!(fs::read_dir(&scratch.root).unwrap().count(), 0);
}

#[test]
fn a_link_that_leads_out_is_refused_wherever_it_stands_in_the_path() {
    let scratch = Scratch::new();
    fs::write(scratch.outside.join("kept.md"), "kept").unwrap();
    fs::create_dir(scratch.root.join("real")).unwrap();
    link_dir(&scratch.outside, &scratch.root.join("out"));
    link_dir(&scratch.outside, &scratch.root.join("real").join("deep"));
    link_file(
        &scratch.outside.join("kept.md"),
        &scratch.root.join("file.md"),
    );
    link_file(
        &scratch.outside.join("new.md"),
        &scratch.root.join("dangling.md"),
    );
    for path in [
        "out/kept.md",
        "out/new.md",
        "out/sub/new.md",
        "real/deep/kept.md",
        "file.md",
        "dangling.md",
    ] {
        assert_eq!(
            code(write(&scratch.root, path, "changed")),
            "outside_root",
            "write {path}"
        );
    }
    let remove = |path: &str| {
        code(run(
            &scratch.root,
            &Operation::Remove(path.into()),
            &mut &b""[..],
        ))
    };
    assert_eq!(remove("out/kept.md"), "outside_root");
    assert_eq!(
        code(run(
            &scratch.root,
            &Operation::Mkdir("out/sub".into()),
            &mut &b""[..]
        )),
        "outside_root"
    );
    write(&scratch.root, "mine.md", "mine").unwrap();
    let out = Operation::Move("mine.md".into(), "out/mine.md".into());
    assert_eq!(
        code(run(&scratch.root, &out, &mut &b""[..])),
        "outside_root"
    );
    let stolen = Operation::Move("out/kept.md".into(), "stolen.md".into());
    assert_eq!(
        code(run(&scratch.root, &stolen, &mut &b""[..])),
        "outside_root"
    );
    assert_eq!(scratch.outside_files(), ["kept.md"]);
    assert_eq!(
        fs::read_to_string(scratch.outside.join("kept.md")).unwrap(),
        "kept"
    );
}

#[cfg(windows)]
#[test]
fn a_junction_is_treated_like_a_link() {
    let scratch = Scratch::new();
    fs::write(scratch.outside.join("kept.md"), "kept").unwrap();
    fs::create_dir(scratch.root.join("2026")).unwrap();
    support::junction(&scratch.outside, &scratch.root.join("out"));
    support::junction(&scratch.root.join("2026"), &scratch.root.join("current"));
    assert_eq!(
        code(write(&scratch.root, "out/new.md", "changed")),
        "outside_root"
    );
    assert_eq!(
        code(write(&scratch.root, "out/kept.md", "changed")),
        "outside_root"
    );
    assert_eq!(
        code(write(&scratch.root, "current/plan.md", "plan")),
        "outside_root"
    );
    assert!(!scratch.root.join("2026").join("plan.md").exists());
    let linked = scratch.base.join("linked-root");
    support::junction(&scratch.root, &linked);
    assert_eq!(code(write(&linked, "2026/plan.md", "plan")), "ok");
    assert_eq!(
        code(run(
            &scratch.root,
            &Operation::Remove("out".into()),
            &mut &b""[..]
        )),
        "ok"
    );
    assert_eq!(scratch.outside_files(), ["kept.md"]);
    assert_eq!(
        fs::read_to_string(scratch.outside.join("kept.md")).unwrap(),
        "kept"
    );
}

#[test]
fn relative_links_that_stay_inside_and_a_linked_root_keep_working() {
    let scratch = Scratch::new();
    fs::create_dir(scratch.root.join("2026")).unwrap();
    link_dir(Path::new("2026"), &scratch.root.join("current"));
    let linked = scratch.base.join("linked-root");
    link_dir(&scratch.root, &linked);
    assert_eq!(code(write(&linked, "current/plan.md", "plan")), "ok");
    assert_eq!(
        fs::read_to_string(scratch.root.join("2026").join("plan.md")).unwrap(),
        "plan"
    );
}

#[test]
fn an_absolute_link_is_refused_and_a_link_itself_can_be_removed() {
    let scratch = Scratch::new();
    fs::create_dir(scratch.root.join("2026")).unwrap();
    link_dir(&scratch.root.join("2026"), &scratch.root.join("current"));
    assert_eq!(
        code(write(&scratch.root, "current/plan.md", "plan")),
        "outside_root"
    );
    assert!(!scratch.root.join("2026").join("plan.md").exists());
    let remove = |path: &str| {
        code(run(
            &scratch.root,
            &Operation::Remove(path.into()),
            &mut &b""[..],
        ))
    };
    assert_eq!(remove("current"), "ok");
    assert_eq!(remove("2026"), "io");
    assert!(scratch.root.join("2026").exists() && !scratch.root.join("current").exists());
}

#[test]
fn removing_a_tree_leaves_what_its_links_point_to() {
    let scratch = Scratch::new();
    fs::write(scratch.outside.join("kept.md"), "kept").unwrap();
    write(&scratch.root, "old/deep/note.md", "note").unwrap();
    link_dir(&scratch.outside, &scratch.root.join("old").join("out"));
    assert_eq!(
        code(run(
            &scratch.root,
            &Operation::RemoveTree("old".into()),
            &mut &b""[..]
        )),
        "ok"
    );
    assert!(!scratch.root.join("old").exists());
    assert_eq!(scratch.outside_files(), ["kept.md"]);
}

#[test]
fn a_move_keeps_an_existing_destination_and_allows_a_new_spelling() {
    let scratch = Scratch::new();
    write(&scratch.root, "a.md", "a").unwrap();
    write(&scratch.root, "b.md", "b").unwrap();
    let rename = |from: &str, to: &str| {
        code(run(
            &scratch.root,
            &Operation::Move(from.into(), to.into()),
            &mut &b""[..],
        ))
    };
    assert_eq!(rename("a.md", "b.md"), "already_exists");
    assert_eq!(fs::read_to_string(scratch.root.join("b.md")).unwrap(), "b");
    assert_eq!(rename("missing.md", "new/missing.md"), "not_found");
    assert!(!scratch.root.join("new").exists());
    assert_eq!(rename("a.md", "archive/2026/a.md"), "ok");
    assert_eq!(rename("b.md", "B.md"), "ok");
    let names: Vec<_> = fs::read_dir(&scratch.root)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert!(
        names.contains(&"B.md".into()) && !names.contains(&"b.md".into()),
        "{names:?}"
    );
}

/// The promise holds while the folder is being changed by others. A write that meets a change may fail; none may land outside.
#[test]
fn writes_stay_inside_while_the_folder_changes() {
    const WRITES: u32 = 100;
    const CHANGES: u32 = 500;
    const LIMIT: Duration = Duration::from_secs(60);
    /// After this many changes the folder rests for one write: on Windows the changes alone leave hardly any write a chance.
    const CHANGES_PER_REST: u32 = 5;
    let scratch = Scratch::new();
    fs::create_dir(scratch.root.join("notes")).unwrap();
    link_dir(&scratch.outside, &scratch.base.join("link"));
    let done = Arc::new(AtomicBool::new(false));
    let changes = Arc::new(AtomicU32::new(0));
    let rests = Arc::new(AtomicBool::new(false));
    let other = std::thread::spawn({
        let (done, changes, rests) = (done.clone(), changes.clone(), rests.clone());
        let notes = scratch.root.join("notes");
        let (link, parked) = (scratch.base.join("link"), scratch.base.join("parked"));
        move || {
            while !done.load(Ordering::Relaxed) {
                // On Windows a folder that is open cannot be renamed; that try is then simply lost.
                if fs::rename(&notes, &parked).is_err() {
                    continue;
                }
                if fs::rename(&link, &notes).is_ok() {
                    changes.fetch_add(1, Ordering::Relaxed);
                    while fs::rename(&notes, &link).is_err() {}
                }
                // A write in between may have created the folder anew; it makes way for the parked one.
                while fs::rename(&parked, &notes).is_err() {
                    let _ = fs::remove_dir_all(&notes);
                }
                if changes
                    .load(Ordering::Relaxed)
                    .is_multiple_of(CHANGES_PER_REST)
                {
                    rests.store(true, Ordering::Release);
                    while rests.load(Ordering::Acquire) && !done.load(Ordering::Relaxed) {
                        std::thread::yield_now();
                    }
                }
            }
        }
    });
    let started = Instant::now();
    let mut written = 0u32;
    let mut index = 0u32;
    while written < WRITES || changes.load(Ordering::Relaxed) < CHANGES {
        index += 1;
        // Every other write starts at a change, so that neither side keeps the folder to itself.
        let before = changes.load(Ordering::Relaxed);
        while index.is_multiple_of(2)
            && changes.load(Ordering::Relaxed) == before
            && !rests.load(Ordering::Acquire)
            && started.elapsed() < LIMIT
        {
            std::thread::yield_now();
        }
        let resting = rests.load(Ordering::Acquire);
        let result = write(&scratch.root, &format!("notes/{}.md", index % 40), "text");
        if resting {
            assert!(result.is_ok(), "refused at rest: {result:?}");
            rests.store(false, Ordering::Release);
        }
        if result.is_ok() {
            written += 1;
        }
        assert!(
            scratch.outside_files().is_empty(),
            "written outside after {index} writes"
        );
        assert!(
            started.elapsed() < LIMIT,
            "only {written} writes and {changes:?} changes"
        );
    }
    done.store(true, Ordering::Relaxed);
    println!(
        "{index} writes, {written} done, {changes:?} changes, {:?}",
        started.elapsed()
    );
    other.join().unwrap();
}

#[test]
fn the_program_answers_with_one_json_line_and_an_exit_code() {
    let scratch = Scratch::new();
    let root = scratch.root.to_str().unwrap();
    assert_eq!(
        helper(&["write", "--root", root, "ä b/n.md", "9"], "텍스트"),
        (0, "{\"ok\":true}\n".into())
    );
    assert_eq!(
        fs::read_to_string(scratch.root.join("ä b").join("n.md")).unwrap(),
        "텍스트"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |name: &str| {
            fs::metadata(scratch.root.join(name))
                .unwrap()
                .permissions()
                .mode()
                & 0o777
        };
        assert_eq!((mode("ä b"), mode("ä b/n.md")), (0o700, 0o600));
    }
    let (status, answer) = helper(&["write", "--root", root, "../out.md", "1"], "x");
    let answer: serde_json::Value = serde_json::from_str(&answer).unwrap();
    assert_eq!(
        (status, &answer["ok"], &answer["code"]),
        (1, &false.into(), &"outside_root".into())
    );
    let gone = scratch.base.join("gone");
    let (status, answer) = helper(
        &["write", "--root", gone.to_str().unwrap(), "a.md", "1"],
        "x",
    );
    assert!(status == 1 && answer.contains("root_unavailable") && !gone.exists());
    assert!(answer.contains("\"os_error\":2"), "{answer}");
    for args in [
        vec![],
        vec!["write"],
        vec!["write", "--root", root],
        vec!["write", "--root", root, "a"],
        vec!["write", "--root", root, "a", "many"],
        vec!["copy", "--root", root, "a"],
        vec!["move", "--root", root, "a"],
        vec!["remove", "--root", root, "a", "b"],
    ] {
        assert_eq!(helper(&args, "").0, 2, "{args:?}");
    }
    assert_eq!(helper(&["selftest"], "").0, 0);
}
