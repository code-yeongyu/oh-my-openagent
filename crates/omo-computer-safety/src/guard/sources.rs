//! The clock and the process source the guard reads.

use std::path::PathBuf;
use std::time::Instant;

use crate::self_set::{read_brain_locks, BrainLock, ProcessInfo, ProcessSnapshot};

/// Milliseconds on a monotonic clock.
pub trait Clock: Send {
    fn now_ms(&self) -> u64;
}

/// The process's monotonic clock, from its creation.
#[derive(Debug, Clone, Copy)]
pub struct MonotonicClock(Instant);

impl MonotonicClock {
    #[must_use]
    pub fn new() -> Self {
        Self(Instant::now())
    }
}

impl Default for MonotonicClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for MonotonicClock {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.0.elapsed().as_millis()).unwrap_or(u64::MAX)
    }
}

/// Where the self set's processes come from: a per-OS reader, or (until it exists) the engine
/// process alone plus the brain lock files under the RUNTIME root; over a backend that numbers
/// its own processes (the fake), that backend's [`ScriptedChain`].
pub trait ProcessSource: Send {
    /// The engine's pid in the world this source reads; `None` when the engine is not one of
    /// its processes.
    fn own_pid(&self) -> Option<u32>;
    fn snapshot(&self) -> ProcessSnapshot;
    fn brain_locks(&self) -> Vec<BrainLock>;
}

/// The engine's own process, with no ancestry, and the lock files under `runtime_root`.
#[derive(Debug, Clone, Default)]
pub struct OwnProcess {
    pub runtime_root: Option<PathBuf>,
}

impl ProcessSource for OwnProcess {
    fn own_pid(&self) -> Option<u32> {
        Some(std::process::id())
    }

    fn snapshot(&self) -> ProcessSnapshot {
        ProcessSnapshot {
            processes: vec![ProcessInfo {
                pid: std::process::id(),
                ppid: 0,
                start: 0,
                name: String::new(),
                tty: None,
                host_pid: None,
                session_leader: true,
            }],
            tty_owners: Vec::new(),
        }
    }

    fn brain_locks(&self) -> Vec<BrainLock> {
        self.runtime_root
            .as_deref()
            .map(read_brain_locks)
            .unwrap_or_default()
    }
}

/// The engine's chain as a backend's own world numbers it (`Backend::self_chain`), root first
/// and the engine last: each pid the parent of the next. Its world has no other process, so no
/// real pid and no real lock file is ever one of its members.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScriptedChain {
    pub chain: Vec<u32>,
}

impl ProcessSource for ScriptedChain {
    fn own_pid(&self) -> Option<u32> {
        self.chain.last().copied()
    }

    fn snapshot(&self) -> ProcessSnapshot {
        let parents = std::iter::once(0).chain(self.chain.iter().copied());
        let processes = self
            .chain
            .iter()
            .zip(parents)
            .zip(0..)
            .map(|((&pid, ppid), start)| ProcessInfo {
                pid,
                ppid,
                start,
                name: String::new(),
                tty: None,
                host_pid: None,
                session_leader: ppid == 0,
            })
            .collect();
        ProcessSnapshot {
            processes,
            tty_owners: Vec::new(),
        }
    }

    fn brain_locks(&self) -> Vec<BrainLock> {
        Vec::new()
    }
}
