//! One UI Automation client behind the two handles the session holds at once: the reader of the
//! backend and the settle source it took from it.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use omo_computer_core::ax::{AxHandle, AxReader, NodeRead, RootRead, Slice};
use omo_computer_core::backend::{AxEvent, BackendClock, BackendResult, SettleSource};
use omo_computer_core::observation::BusyIndicator;

use crate::uia::seam::UiaServer;
use crate::uia::WinUia;

pub(super) struct Automation<U, H> {
    uia: Arc<Mutex<WinUia<U>>>,
    host: Arc<H>,
}

impl<U, H> Clone for Automation<U, H> {
    fn clone(&self) -> Self {
        Self {
            uia: Arc::clone(&self.uia),
            host: Arc::clone(&self.host),
        }
    }
}

impl<U: UiaServer, H> Automation<U, H> {
    pub(super) fn new(server: U, host: Arc<H>) -> Self {
        Self {
            uia: Arc::new(Mutex::new(WinUia::new(server))),
            host,
        }
    }

    fn lock(&self) -> MutexGuard<'_, WinUia<U>> {
        self.uia.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl<U: UiaServer, H> AxReader for Automation<U, H> {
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

impl<U: UiaServer, H: BackendClock + Send + Sync> SettleSource for Automation<U, H> {
    fn wait_event(&mut self, until_ms: u64) -> BackendResult<Option<AxEvent>> {
        // The caller's time is the backend's; the server counts from its own start.
        let left = until_ms.saturating_sub(self.host.now_ms());
        let mut uia = self.lock();
        let until = uia.now_ms().saturating_add(left);
        uia.wait_event(until)
    }

    fn busy(&mut self, window: &str) -> BackendResult<Option<BusyIndicator>> {
        self.lock().busy(window)
    }
}
