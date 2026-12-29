//! `windows` lists every matching window without reserving it.

use omo_computer_core::backend::{Refusal, WindowFilter};
use omo_computer_core::listing::WindowInfo;
use omo_computer_core::params::{ReportMode, WindowsParams};
use omo_computer_core::requests::{read_windows, ReadRequest};
use omo_computer_core::results::{LegacyWindow, WindowsReply};

use crate::{Session, NOT_OPEN};

impl Session {
    /// # Errors
    /// The session is closed or the backend refused the listing.
    pub fn windows(&mut self, params: WindowsParams) -> Result<WindowsReply, Refusal> {
        let mode = self.opened.as_ref().ok_or(NOT_OPEN)?.report_mode;
        let ReadRequest::Windows { app, title, pid } = read_windows(params) else {
            unreachable!("read_windows always reads a windows request");
        };
        let filter = WindowFilter { app, title, pid };
        match mode {
            ReportMode::Null => Ok(WindowsReply::Legacy(
                self.backend
                    .windows(&filter)?
                    .windows
                    .into_iter()
                    .map(legacy)
                    .collect(),
            )),
            ReportMode::Object => self.in_use_stamped(&filter).map(WindowsReply::Object),
        }
    }

    /// Every listed window.
    pub(crate) fn listed(&mut self) -> Result<Vec<WindowInfo>, Refusal> {
        self.in_use_stamped(&WindowFilter::default())
    }

    fn in_use_stamped(&mut self, filter: &WindowFilter) -> Result<Vec<WindowInfo>, Refusal> {
        let mut rows = self.backend.windows(filter)?.windows;
        let control = &self.funnel.control;
        let now = control.now_ms();
        for window in &mut rows {
            window.in_use = control
                .reservations
                .check(&control.token, std::slice::from_ref(&window.id), now)
                .is_err();
        }
        Ok(rows)
    }
}

fn legacy(window: WindowInfo) -> LegacyWindow {
    LegacyWindow {
        id: window.id,
        title: window.title,
        app: window.app,
        pid: window.identity.pid,
        x: window.bounds.x as i32,
        y: window.bounds.y as i32,
        width: window.bounds.width as u32,
        height: window.bounds.height as u32,
        focused: window.focused,
        elevated: window.identity.hwnd.map(|_| window.elevated),
    }
}
