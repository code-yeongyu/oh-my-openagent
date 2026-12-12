//! The Windows settle reads: the four handlers' feed attributed to top-level windows, and the
//! loading predicate over the window's tree. No poll and no sleep: every wait is the feed's,
//! bounded by the caller's deadline.

use std::collections::VecDeque;

use omo_computer_core::ax::{Slice, SLICE_MS};
use omo_computer_core::backend::{AxEvent, BackendResult, SettleSource};
use omo_computer_core::observation::BusyIndicator;

use super::handlers::WINDOW_CLOSED_KIND;
use super::node::indicator;
use super::reader::{WinUia, CHILD_BATCH};
use super::seam::UiaServer;

/// Elements the loading predicate reads at most per window.
pub const BUSY_NODE_BUDGET: usize = 256;

impl<S: UiaServer> SettleSource for WinUia<S> {
    fn wait_event(&mut self, until_ms: u64) -> BackendResult<Option<AxEvent>> {
        let Some(change) = self.server.wait_change(until_ms) else {
            return Ok(None);
        };
        if change.kind == WINDOW_CLOSED_KIND {
            if let Some(hwnd) = change.window {
                self.watch.closed(hwnd);
                self.server.unwatch(hwnd);
            }
        }
        Ok(Some(AxEvent {
            kind: change.kind,
            window: change.window.map(|w| w.to_string()).unwrap_or_default(),
        }))
    }

    fn busy(&mut self, window: &str) -> BackendResult<Option<BusyIndicator>> {
        let (hwnd, _, root) = self.window(window)?;
        self.ensure_watched(hwnd);
        let mut queue = VecDeque::from([root]);
        let mut read = 0;
        while let Some(element) = queue.pop_front() {
            if read >= BUSY_NODE_BUDGET {
                break;
            }
            read += 1;
            let Slice::Read(Some(props)) = self.server.read(element, SLICE_MS) else {
                continue;
            };
            if let Some(found) = indicator(&props) {
                return Ok(Some(found));
            }
            if props.child_count > 0 {
                if let Slice::Read(children) =
                    self.server.children(element, 0, CHILD_BATCH, SLICE_MS)
                {
                    queue.extend(children);
                }
            }
        }
        Ok(None)
    }
}
