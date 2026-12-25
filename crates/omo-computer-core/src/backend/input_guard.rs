//! The input guard a host puts in front of the desktop during a foreground lease: what it sees,
//! how each input is judged and what it tells the session. An OS guard classifies its events into
//! [`GuardInput`] and applies [`GuardPolicy::judge`]; when a lease ends is the session's.

use super::BackendResult;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputKind {
    Escape,
    Other,
}

/// One key or pointer event as the host saw it; `tag` is the source tag it carried.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GuardInput {
    pub kind: InputKind,
    pub tag: Option<u64>,
}

/// Why the guard asks the session to end the lease.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuardSignal {
    Escape,
    Human,
}

/// What the guard does with one input. Only `Pass` reaches the apps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub enum GuardVerdict {
    Pass,
    Discard,
    /// Discarded, and [`InputGuard::poll`] answers the signal.
    End(GuardSignal),
}

/// How one session's leases are guarded.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct GuardPolicy {
    pub engine_tag: Option<u64>,
    /// Drop the user's input instead of ending the lease (`foreground_input_lock`).
    pub hold: bool,
}

impl GuardPolicy {
    pub fn judge(self, input: GuardInput) -> GuardVerdict {
        if input.tag.is_some() && input.tag == self.engine_tag {
            return GuardVerdict::Pass;
        }
        match input.kind {
            InputKind::Escape => GuardVerdict::End(GuardSignal::Escape),
            InputKind::Other if self.hold => GuardVerdict::Discard,
            InputKind::Other => GuardVerdict::End(GuardSignal::Human),
        }
    }
}

/// The host's input filter. A listen-only listener cannot implement it: the input would arrive.
pub trait InputGuard: Send {
    /// Starts judging input for a new lease, with no signal left from an earlier one.
    ///
    /// # Errors
    /// The host cannot withhold input; the lease is refused before the desktop changes.
    fn arm(&mut self, policy: GuardPolicy) -> BackendResult<()>;

    /// The next signal seen since the last poll.
    ///
    /// # Errors
    /// The guard no longer sees input: the lease ends.
    fn poll(&mut self) -> BackendResult<Option<GuardSignal>>;

    /// The lease ended and the desktop is restored: every input passes again.
    fn disarm(&mut self);
}
