//! What a settle reads: the backend's monotonic clock and its settle source. Every wait is cut into
//! guard polls, so the user's input ends a foreground lease during it and a cancel ends the wait.

use omo_computer_core::backend::{
    AxEvent, Backend, BackendResult, NotificationFingerprint, SettleSource,
};
use omo_computer_core::observation::BusyIndicator;

use crate::grant::{Control, CANCELLED, GUARD_POLL_MS};

/// The reads one settle takes. The engine's feed is its backend; a test feed may step a wall
/// clock beside the monotonic one to prove that a wait reads only the monotonic one.
pub trait Feed {
    /// The backend's monotonic clock in milliseconds.
    fn now_ms(&self) -> u64;

    /// The next observer event, or `None` at `until_ms`.
    ///
    /// # Errors
    /// The backend has no observer, or the host cancelled the call.
    fn wait_event(&mut self, until_ms: u64) -> BackendResult<Option<AxEvent>>;

    /// The loading indicator `window` shows now.
    ///
    /// # Errors
    /// The indicator cannot be read.
    fn busy(&mut self, window: &str) -> BackendResult<Option<BusyIndicator>>;
}

/// The engine's feed: the session's backend, its clock and its settle source.
pub(crate) struct BackendFeed<'a> {
    control: &'a mut Control,
    backend: &'a mut dyn Backend,
    source: Box<dyn SettleSource>,
}

/// The feed of `backend`; `None` when it has no clock or no settle source.
pub(crate) fn feed<'a>(
    backend: &'a mut dyn Backend,
    control: &'a mut Control,
) -> Option<BackendFeed<'a>> {
    backend.clock()?;
    let source = backend.settle_source()?;
    Some(BackendFeed {
        control,
        backend,
        source,
    })
}

impl BackendFeed<'_> {
    /// The backend, for the reads a `waitFor` predicate matches an event against.
    pub(crate) fn backend(&mut self) -> &mut dyn Backend {
        &mut *self.backend
    }

    /// The next event the source already holds, without a wait. [`Feed::wait_event`] answers none once
    /// its deadline is here, so it cannot empty the queue.
    ///
    /// # Errors
    /// The source can no longer be read.
    pub(crate) fn queued(&mut self) -> BackendResult<Option<AxEvent>> {
        let now = self.now_ms();
        self.source.wait_event(now)
    }

    /// # Errors
    /// The backend has no notification surface.
    pub(crate) fn notifications(&mut self) -> BackendResult<Vec<NotificationFingerprint>> {
        self.source.notifications()
    }
}

impl Feed for BackendFeed<'_> {
    fn now_ms(&self) -> u64 {
        self.backend.clock().map_or(0, |clock| clock.now_ms())
    }

    fn wait_event(&mut self, until_ms: u64) -> BackendResult<Option<AxEvent>> {
        // A source may serve its queue before it looks at the clock. A wait that reads the window on
        // each event would then never end while events keep coming.
        if self.now_ms() >= until_ms {
            return Ok(None);
        }
        loop {
            let step = until_ms.min(self.now_ms().saturating_add(GUARD_POLL_MS));
            let event = self.source.wait_event(step)?;
            self.control.poll_guard(self.backend);
            if self.control.cancel.is_requested() {
                return Err(CANCELLED);
            }
            if event.is_some() || step == until_ms {
                return Ok(event);
            }
        }
    }

    fn busy(&mut self, window: &str) -> BackendResult<Option<BusyIndicator>> {
        self.source.busy(window)
    }
}
