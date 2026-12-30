//! The host's cancel of the running call. The engine's reader requests it while the call runs, and
//! every wait of the call looks at it, in the session and in the backend.

use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// Clones share one request.
#[derive(Debug, Clone, Default)]
pub struct Cancel(Arc<Shared>);

#[derive(Debug, Default)]
struct Shared {
    at: Mutex<Option<Instant>>,
    requested: Condvar,
}

impl Cancel {
    fn at(&self) -> MutexGuard<'_, Option<Instant>> {
        self.0.at.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Asks the running call to end. A second request changes nothing.
    pub fn request(&self) {
        self.at().get_or_insert_with(Instant::now);
        self.0.requested.notify_all();
    }

    /// The call is over: the next one is not cancelled.
    pub fn clear(&self) {
        *self.at() = None;
    }

    #[must_use]
    pub fn requested_at(&self) -> Option<Instant> {
        *self.at()
    }

    #[must_use]
    pub fn is_requested(&self) -> bool {
        self.requested_at().is_some()
    }

    /// Waits for a request, for at most `limit`.
    pub fn wait(&self, limit: Duration) {
        let waited = self
            .0
            .requested
            .wait_timeout_while(self.at(), limit, |at| at.is_none());
        drop(waited);
    }
}
