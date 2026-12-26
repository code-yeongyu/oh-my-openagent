//! Which process is behind a window, whether it is still that process, and the file it runs. The
//! Wayland backend checks a window's owner with it; the X11 backend reads its own facts.

use std::fs;
use std::os::unix::fs::MetadataExt;

/// What `/proc` says about a client's process.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ProcessFacts {
    /// `starttime` of `/proc/<pid>/stat` (clock ticks since boot).
    pub start: u64,
    /// The process belongs to another uid than this engine's.
    pub elevated: bool,
}

/// The file `pid` runs; `None` when it is gone or belongs to another user.
#[must_use]
pub fn executable(pid: u32) -> Option<std::path::PathBuf> {
    fs::read_link(format!("/proc/{pid}/exe")).ok()
}

/// Reads `/proc/<pid>`; a process gone or unreadable reads as start 0, not elevated.
#[must_use]
pub fn process_facts(pid: u32) -> ProcessFacts {
    let start = fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|stat| {
            let after_comm = stat.rsplit_once(')')?.1;
            after_comm.split_whitespace().nth(19)?.parse().ok()
        })
        .unwrap_or(0);
    let owner = fs::metadata(format!("/proc/{pid}")).map(|meta| meta.uid());
    let own = fs::metadata("/proc/self").map(|meta| meta.uid());
    let elevated = matches!((owner, own), (Ok(owner), Ok(own)) if owner != own);
    ProcessFacts { start, elevated }
}
