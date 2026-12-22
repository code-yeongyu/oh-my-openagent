use omo_computer_core::backend::{Refusal, PRESENCE_UNAVAILABLE};

/// Why the overlay could not be started, moved or trusted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PresenceFault {
    /// The colour is not one of the shipped session colours.
    UnknownColour,
    /// The sample is on no display the overlay covers. Nothing was sent.
    OffDisplay,
    /// The helper executable did not start.
    NotStarted,
    /// The helper exited, or an earlier fault retired it.
    HelperGone,
    /// No acknowledgement arrived within the limit.
    Timeout,
    /// The user ended the lease before the helper answered.
    Interrupted,
    /// The acknowledgement was malformed or answered another process, request or lease.
    Protocol,
    /// A panel lost a required window property, or the set of panels changed.
    Surface,
    /// The mark is missing, or drawn elsewhere or in another colour.
    Mark,
}

impl From<PresenceFault> for Refusal {
    /// A lease only needs to know that its surface is not there.
    fn from(_: PresenceFault) -> Self {
        PRESENCE_UNAVAILABLE
    }
}
