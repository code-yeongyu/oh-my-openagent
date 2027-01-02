//! One accessibility client behind the handles the session holds at once: the reader and the actor of
//! the backend, and the settle source it took from it.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use omo_computer_core::ax::{AxActor, AxHandle, AxReader, NodeRead, RootRead, Slice};
use omo_computer_core::backend::{
    AxEvent, BackendClock, BackendResult, Delivered, NotificationFingerprint, Semantic,
    SettleSource,
};
use omo_computer_core::observation::BusyIndicator;

use crate::ax::seam::AxServer;
use crate::ax::MacAx;

pub(super) struct Automation<S, H> {
    ax: Arc<Mutex<MacAx<S>>>,
    host: Arc<H>,
}

impl<S, H> Clone for Automation<S, H> {
    fn clone(&self) -> Self {
        Self {
            ax: Arc::clone(&self.ax),
            host: Arc::clone(&self.host),
        }
    }
}

impl<S: AxServer, H> Automation<S, H> {
    pub fn new(server: S, host: Arc<H>) -> Self {
        Self {
            ax: Arc::new(Mutex::new(MacAx::new(server))),
            host,
        }
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, MacAx<S>> {
        self.ax.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl<S: AxServer, H> AxReader for Automation<S, H> {
    fn now_ms(&self) -> u64 {
        self.lock().now_ms()
    }

    fn root(&mut self, window: &str) -> BackendResult<RootRead> {
        self.lock().root(window)
    }

    fn children(&mut self, parent: AxHandle, from: u32, slice_ms: u64) -> Slice<Vec<NodeRead>> {
        self.lock().children(parent, from, slice_ms)
    }

    fn node(&mut self, handle: AxHandle, slice_ms: u64) -> Slice<Option<NodeRead>> {
        self.lock().node(handle, slice_ms)
    }
}

impl<S: AxServer, H> AxActor for Automation<S, H> {
    fn perform(&mut self, handle: AxHandle, action: &Semantic) -> BackendResult<Delivered> {
        self.lock().perform(handle, action)
    }

    fn set_value(&mut self, handle: AxHandle, value: &str) -> BackendResult<Delivered> {
        self.lock().set_value(handle, value)
    }
}

impl<S: AxServer, H: BackendClock + Send + Sync> SettleSource for Automation<S, H> {
    fn wait_event(&mut self, until_ms: u64) -> BackendResult<Option<AxEvent>> {
        // The caller's time is the backend's; the server counts from its own start.
        let left = until_ms.saturating_sub(self.host.now_ms());
        let mut ax = self.lock();
        let until = ax.now_ms().saturating_add(left);
        ax.wait_event(until)
    }

    fn busy(&mut self, window: &str) -> BackendResult<Option<BusyIndicator>> {
        self.lock().busy(window)
    }

    fn notifications(&mut self) -> BackendResult<Vec<NotificationFingerprint>> {
        self.lock().notifications()
    }
}
