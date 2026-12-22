//! The Windows UIA server: one `IUIAutomation` on a dedicated thread ([`thread`]) that owns
//! every element and every handler, asked over a channel with a per-call reply so a hung
//! provider costs the caller its slice, never more. Handler callbacks arrive on UIA's own
//! threads and reach [`Server::wait_change`] through a bounded channel: no polling, no sleep.

mod cached;
mod listeners;
pub(crate) mod owner;
mod thread;

#[cfg(test)]
mod live_tests;

use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use omo_computer_core::ax::Slice;

use super::handlers::HandlerSet;
use super::seam::{Change, Element, Owner, Props, UiaServer};
use thread::Request;

/// How long a registration request waits for the UIA thread.
const REGISTER_WAIT: Duration = Duration::from_secs(2);
/// How long the window element lookup may take.
const LOOKUP_WAIT: Duration = Duration::from_millis(500);

pub struct Server {
    requests: Sender<Request>,
    changes: Receiver<Change>,
    start: Instant,
}

impl Server {
    /// Starts the UIA thread; `None` when the thread or the UIA client cannot start.
    #[must_use]
    pub fn start() -> Option<Self> {
        let (requests, changes) = thread::start()?;
        Some(Self {
            requests,
            changes,
            start: Instant::now(),
        })
    }

    fn ask<T>(&self, wait: Duration, request: impl FnOnce(Sender<T>) -> Request) -> Slice<T> {
        let (reply, answer) = channel();
        if self.requests.send(request(reply)).is_err() {
            return Slice::Hung;
        }
        match answer.recv_timeout(wait) {
            Ok(value) => Slice::Read(value),
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => Slice::Hung,
        }
    }
}

impl UiaServer for Server {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.start.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn window_owner(&mut self, hwnd: u32) -> Option<Owner> {
        owner::of(hwnd)
    }

    fn window(&mut self, hwnd: u32) -> Option<Element> {
        match self.ask(LOOKUP_WAIT, |reply| Request::Window(hwnd, reply)) {
            Slice::Read(element) => element,
            Slice::Hung => None,
        }
    }

    fn read(&mut self, element: Element, slice_ms: u64) -> Slice<Option<Props>> {
        self.ask(Duration::from_millis(slice_ms), |reply| {
            Request::Read(element, reply)
        })
    }

    fn children(
        &mut self,
        element: Element,
        from: u32,
        count: u32,
        slice_ms: u64,
    ) -> Slice<Vec<Element>> {
        let all = self.ask(Duration::from_millis(slice_ms), |reply| {
            Request::Children(element, reply)
        });
        let from = usize::try_from(from).unwrap_or(usize::MAX);
        let count = usize::try_from(count).unwrap_or(usize::MAX);
        match all {
            Slice::Hung => Slice::Hung,
            Slice::Read(all) => Slice::Read(all.into_iter().skip(from).take(count).collect()),
        }
    }

    fn watch(&mut self, hwnd: u32, wanted: HandlerSet) -> HandlerSet {
        match self.ask(REGISTER_WAIT, |reply| Request::Watch(hwnd, wanted, reply)) {
            Slice::Read(took) => took,
            Slice::Hung => HandlerSet::EMPTY,
        }
    }

    fn unwatch(&mut self, hwnd: u32) {
        let _ = self.requests.send(Request::Unwatch(hwnd));
    }

    fn wait_change(&mut self, until_ms: u64) -> Option<Change> {
        let left = until_ms.saturating_sub(self.now_ms());
        self.changes.recv_timeout(Duration::from_millis(left)).ok()
    }
}
