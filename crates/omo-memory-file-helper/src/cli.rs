//! `omo-memory-file-helper <operation> --root <folder> <path> [<new path> or <bytes>]`. `write` reads that many bytes from
//! stdin; if fewer arrive, the file stays as it was.
//! One JSON line on stdout answers: `{"ok":true}`, or `{"ok":false,"code":…,"detail":…,"os_error":…}` with exit code 1.
//! A call that is not understood exits 2 and changes nothing.

use crate::{run, Operation};
use serde_json::json;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::PathBuf;

const USAGE: &str = "usage: omo-memory-file-helper mkdir|remove|remove-tree --root <folder> <path>\n       omo-memory-file-helper write --root <folder> <path> <bytes>\n       omo-memory-file-helper move --root <folder> <path> <new path>\n       omo-memory-file-helper selftest";

pub fn main_with(
    args: impl IntoIterator<Item = OsString>,
    input: &mut dyn Read,
    output: &mut dyn Write,
    errors: &mut dyn Write,
) -> i32 {
    let args: Vec<OsString> = args.into_iter().collect();
    if args.len() == 1 && args[0] == "selftest" {
        return selftest(output);
    }
    let Some((root, operation)) = parse(args) else {
        let _ = writeln!(errors, "{USAGE}");
        return 2;
    };
    let (answer, code) = match run(&root, &operation, input) {
        Ok(()) => (json!({ "ok": true }), 0),
        Err(failure) => (
            json!({ "ok": false, "code": failure.code(), "detail": failure.detail(), "os_error": failure.os_error() }),
            1,
        ),
    };
    if writeln!(output, "{answer}")
        .and_then(|()| output.flush())
        .is_err()
    {
        return 1;
    }
    code
}

fn parse(args: Vec<OsString>) -> Option<(PathBuf, Operation)> {
    let mut args = args.into_iter();
    let name = args.next()?;
    if args.next()? != "--root" {
        return None;
    }
    let root = PathBuf::from(args.next()?);
    let path = PathBuf::from(args.next()?);
    let second = args.next().map(PathBuf::from);
    if args.next().is_some() {
        return None;
    }
    let operation = match (name.to_str()?, second) {
        ("mkdir", None) => Operation::Mkdir(path),
        ("write", Some(size)) => Operation::Write(path, size.to_str()?.parse().ok()?),
        ("remove", None) => Operation::Remove(path),
        ("remove-tree", None) => Operation::RemoveTree(path),
        ("move", Some(to)) => Operation::Move(path, to),
        _ => return None,
    };
    Some((root, operation))
}

/// Proves on the shipped file that it starts on this system, writes inside a folder and refuses to write outside it.
fn selftest(output: &mut dyn Write) -> i32 {
    let base = std::env::temp_dir().join(format!("omo-memory-file-helper-{}", std::process::id()));
    let root = base.join("root");
    let ok = std::fs::create_dir_all(&root).is_ok()
        && run(
            &root,
            &Operation::Write("a/b.md".into(), 8),
            &mut &b"selftest"[..],
        )
        .is_ok()
        && std::fs::read(root.join("a").join("b.md")).is_ok_and(|text| text == b"selftest")
        && run(
            &root,
            &Operation::Write("../out.md".into(), 2),
            &mut &b"no"[..],
        )
        .is_err_and(|failure| failure.code() == "outside_root")
        && !base.join("out.md").exists();
    let _ = std::fs::remove_dir_all(&base);
    let _ = writeln!(
        output,
        "{}",
        json!({ "selftest": ok, "os": std::env::consts::OS, "arch": std::env::consts::ARCH })
    );
    i32::from(!ok)
}
