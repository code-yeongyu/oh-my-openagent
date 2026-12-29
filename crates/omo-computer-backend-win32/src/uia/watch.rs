//! The settle watch's state machine: which of the four handlers each window still needs. A
//! window is armed only when all four took; a handler that did not take is asked for again at
//! the next read, one that took is never registered twice. The focus handler is process-wide,
//! so once it took no window asks for it again. A closed window drops its handlers, so a
//! window that reuses the HWND is armed afresh.

use std::collections::BTreeMap;

use super::handlers::{Handler, HandlerSet};

#[derive(Debug, Default)]
pub struct Watch {
    windows: BTreeMap<u32, HandlerSet>,
    focus: bool,
}

impl Watch {
    /// The handlers `hwnd` still needs registered; empty once it is armed.
    #[must_use]
    pub fn wanted(&self, hwnd: u32) -> HandlerSet {
        let took = self.windows.get(&hwnd).copied().unwrap_or_default();
        let took = if self.focus {
            took.with(Handler::Focus)
        } else {
            took
        };
        HandlerSet::ALL.without(took)
    }

    /// Records the handlers the server answered as taken for `hwnd`.
    pub fn took(&mut self, hwnd: u32, took: HandlerSet) {
        self.focus |= took.contains(Handler::Focus);
        let entry = self.windows.entry(hwnd).or_default();
        *entry = entry.union(took.without(HandlerSet::of(&[Handler::Focus])));
    }

    /// The window closed: its handlers are gone with it.
    pub fn closed(&mut self, hwnd: u32) {
        self.windows.remove(&hwnd);
    }

    #[must_use]
    pub fn armed(&self, hwnd: u32) -> bool {
        self.wanted(hwnd).is_empty()
    }
}
