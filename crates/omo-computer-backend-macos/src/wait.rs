//! Waiting for another process under a lease: every such wait has a limit and ends at once when the
//! user ends the lease.

use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use crate::guard::GuardView;

/// The time between two looks at the guard.
const LOOK_EVERY: Duration = Duration::from_millis(20);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoReply {
    /// None came within the limit.
    Timeout,
    /// The user ended the lease first.
    Interrupted,
    /// The other side is gone.
    Gone,
}

/// The next reply.
///
/// # Errors
/// Why there is none.
pub fn reply<T>(replies: &Receiver<T>, limit: Duration, guard: &GuardView) -> Result<T, NoReply> {
    let until = Instant::now() + limit;
    loop {
        let left = until.saturating_duration_since(Instant::now());
        match replies.recv_timeout(left.min(LOOK_EVERY)) {
            Ok(reply) => return Ok(reply),
            Err(RecvTimeoutError::Disconnected) => return Err(NoReply::Gone),
            Err(RecvTimeoutError::Timeout) if guard.has_ended() => {
                return Err(NoReply::Interrupted)
            }
            Err(RecvTimeoutError::Timeout) if left.is_zero() => return Err(NoReply::Timeout),
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
}
