//! The hooks as the guard needs them. `os` installs the real ones; tests fake them, so every rule
//! above the seam runs on every OS.

use std::sync::mpsc::Sender;
use std::time::{Duration, Instant};

use super::judge::Judge;

pub trait HookServer: Send {
    type Hooks: Hooks;

    /// The longest the hooks' thread can be away with the system sure to have kept its hooks.
    /// `None` when no such time can be told: a lost hook would go unnoticed.
    fn lost_after(&self) -> Option<Duration>;

    /// The clock every event and beat is stamped with.
    fn now(&self) -> Instant;

    /// Hooks that ask `judge` about every key and pointer event before any app sees it. Their
    /// thread sends a beat well within [`Self::lost_after`], for as long as it can answer.
    /// `None` when the system refuses either hook.
    fn install(&mut self, judge: Judge, beats: Sender<Instant>) -> Option<Self::Hooks>;
}

pub trait Hooks: Send + Sync + 'static {
    /// Takes the hooks out from the calling thread, so a stuck hook thread cannot keep them.
    /// Later calls do nothing.
    fn remove(&self);
}
