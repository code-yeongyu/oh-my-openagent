//! The background route has no global HID post and one per-process entry point (plan item M4a
//! asks for this source check: a linked but uncalled symbol is invisible to a behaviour test).

use std::path::{Path, PathBuf};

const GLOBAL: [&str; 6] = [
    "CGEventPost(",
    "\"CGEventPost\"",
    "kCGHIDEventTap",
    "CGPostMouseEvent",
    "CGWarpMouseCursorPosition",
    "IOHIDPostEvent",
];

/// Every line of production source under `dir`, comments removed.
fn code(dir: &Path) -> Vec<String> {
    let mut lines = Vec::new();
    for entry in std::fs::read_dir(dir).expect("the route's sources") {
        let path: PathBuf = entry.expect("an entry").path();
        if path.is_dir() {
            if path.file_name().is_some_and(|name| name != "tests") {
                lines.extend(code(&path));
            }
            continue;
        }
        let text = std::fs::read_to_string(&path).expect("a source file");
        lines.extend(
            text.lines()
                .filter(|l| !l.trim_start().starts_with("//"))
                .map(str::to_owned),
        );
    }
    lines
}

fn global_posts(lines: &[String]) -> Vec<&String> {
    lines
        .iter()
        .filter(|l| GLOBAL.iter().any(|name| l.contains(name)))
        .collect()
}

#[test]
fn no_source_of_the_route_names_a_global_hid_post() {
    let lines = code(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src/pointer"));
    assert_eq!(global_posts(&lines), Vec::<&String>::new());
    let entries = lines.iter().filter(|l| l.contains("PostToPid\"")).count();
    assert_eq!(
        entries, 1,
        "SLEventPostToPid and CGEventPostToPid are one entry point: resolve one"
    );
    assert!(!lines.iter().any(|l| l.contains("CGEventPostToPid")));
}

#[test]
fn the_check_sees_a_global_post() {
    let bad = vec![
        "    CGEventPost(0, event);".to_owned(),
        "let tap = kCGHIDEventTap;".to_owned(),
    ];
    assert_eq!(global_posts(&bad).len(), 2);
}
