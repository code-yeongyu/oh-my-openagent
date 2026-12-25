//! The input guard a host puts in front of the desktop during a foreground lease: what it sees,
//! how each input is judged and what it tells the session. An OS guard classifies its events into
//! [`GuardInput`] and applies [`GuardPolicy::judge`]; when a lease ends is the session's.

use super::BackendResult;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(kani, derive(kani::Arbitrary))]
pub enum InputKind {
    Escape,
    Other,
}

/// One key or pointer event as the host saw it; `tag` is the source tag it carried.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(kani, derive(kani::Arbitrary))]
pub struct GuardInput {
    pub kind: InputKind,
    pub tag: Option<u64>,
}

/// Why the guard asks the session to end the lease.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(kani, derive(kani::Arbitrary))]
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
#[cfg_attr(kani, derive(kani::Arbitrary))]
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
///
/// A lease's guard judges the user's input and withholds it while the desktop is the agent's. The
/// session polls while the lease lives, and at its end calls [`InputGuard::disarm`] once.
///
/// Withholding after the lease: a key or button whose press was withheld and is still down stays
/// withheld, repeats and release, until it comes up or the backend's finite drain limit passes
/// (measured on the backend's clock). Everything else passes at once. Past the limit the user's
/// input wins: that key passes too, although an app may then see a repeat of a press it never saw.
pub trait InputGuard: Send {
    /// Starts judging input for a new lease, with no signal left from an earlier one. A drain the
    /// last lease left behind is taken over: the new guard goes on withholding exactly those keys
    /// (their repeats and release, never a signal) until each comes up or the drain's limit. A
    /// fresh press ends the drain of its key and is judged as the user's input.
    ///
    /// # Errors
    /// The host cannot withhold input; the lease is refused before the desktop changes.
    fn arm(&mut self, policy: GuardPolicy) -> BackendResult<()>;

    /// The next signal seen since the last poll. Takes the signal only; a signal set by another
    /// end is kept until a poll or [`InputGuard::disarm`] consumes it.
    ///
    /// # Errors
    /// The guard no longer sees input: the lease ends.
    fn poll(&mut self) -> BackendResult<Option<GuardSignal>>;

    /// The lease ended and the desktop is restored: ends the guard and answers what no poll has
    /// read.
    ///
    /// First the guard stops judging, so no later input can become a signal. Only then it answers
    /// the strongest signal no poll has read: Escape before Human. One read, one owner: the session
    /// takes the end of the lease from this answer and never polls once more before it.
    ///
    /// A key or button whose press was withheld and is still down stays withheld, repeats and
    /// release, until it comes up or the backend's finite drain limit passes. Everything else
    /// passes at once. Past the limit the user's input wins: that key passes too, although an app
    /// may then see a repeat of a press it never saw.
    ///
    /// Not armed, or disarmed twice: `None`. A lost guard still answers an unread signal; with none
    /// it answers `None`. Dropping the guard gives every input back at once, without a drain.
    #[must_use = "an unread Escape is the user's stop"]
    fn disarm(&mut self) -> Option<GuardSignal>;
}
