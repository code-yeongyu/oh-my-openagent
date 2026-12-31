//! What happens after an application was asked for a window: the window appears, or the application
//! comes to the front, or neither in time.

use std::collections::BTreeSet;

use super::seam::{AppWindows, Bundle, Desk};
use super::{Failure, Front, Opened, GIVE_BACK_DEADLINE_MS, SETTLE_MS};
use crate::capture::types::CgWindow;

pub struct Watch<'a> {
    pub bundle: &'a Bundle,
    /// The windows in sight before the application was asked.
    pub old: BTreeSet<u32>,
    /// The application the user worked in.
    pub origin: u32,
    /// The user worked in this application already, so it cannot come forward.
    pub was_front: bool,
    pub until_ms: u64,
}

impl Watch<'_> {
    pub fn run<D: Desk + ?Sized>(
        &self,
        desk: &mut D,
        interrupted: &mut dyn FnMut() -> bool,
    ) -> Result<Opened, Failure> {
        let mut has_user_moved = false;
        // The window that appeared, and since when it has been there.
        let mut proven: Option<(u32, u64)> = None;
        loop {
            let pids = desk.processes(self.bundle);
            let mut windows = open_windows(desk, &pids).unwrap_or_default();
            windows.retain(|w| !self.old.contains(&w.number));
            let window = windows
                .iter()
                .find(|w| proven.is_some_and(|(number, _)| number == w.number))
                .or(windows.first());
            // Read after the windows: one counts only while its application is still behind.
            let front = desk.front_pid();
            match front.filter(|pid| !self.was_front && pids.contains(pid)) {
                Some(pid) => {
                    return Err(Failure::CameForward {
                        pid,
                        window: window.map(|w| w.number),
                        front: if has_user_moved {
                            Front::UserMovedOn
                        } else {
                            self.give_back(desk, &pids)
                        },
                    })
                }
                // A front that cannot be read says nothing about the user.
                None => {
                    if let Some(pid) = front {
                        has_user_moved = pid != self.origin;
                    }
                }
            }
            if interrupted() {
                return Err(Failure::Interrupted);
            }
            let now = desk.now_ms();
            let since = proven
                .filter(|(number, _)| window.is_some_and(|w| w.number == *number))
                .map_or(now, |(_, since)| since);
            proven = window.map(|w| (w.number, since));
            let mut until_ms = self.until_ms;
            if let Some(window) = window {
                if now >= since.saturating_add(SETTLE_MS) && front.is_some() {
                    return Ok(Opened::Appeared {
                        pid: window.pid,
                        window: window.number,
                    });
                }
                until_ms = until_ms.saturating_add(SETTLE_MS);
            }
            if now >= until_ms {
                return Err(Failure::NoWindow);
            }
            desk.pause(until_ms);
        }
    }

    /// Puts the user's application in front again, once. Whatever else is in front by now is the
    /// user's doing and stays.
    fn give_back<D: Desk + ?Sized>(&self, desk: &mut D, pids: &[u32]) -> Front {
        let settled = |front: Option<u32>| match front {
            Some(pid) if pid == self.origin => Some(Front::GivenBack),
            Some(pid) if !pids.contains(&pid) => Some(Front::UserMovedOn),
            Some(_) | None => None,
        };
        if let Some(front) = settled(desk.front_pid()) {
            return front;
        }
        if !desk.bring_forward(self.origin) {
            return Front::Kept;
        }
        let until_ms = desk.now_ms().saturating_add(GIVE_BACK_DEADLINE_MS);
        loop {
            if let Some(front) = settled(desk.front_pid()) {
                return front;
            }
            if desk.now_ms() >= until_ms {
                return Front::Kept;
            }
            desk.pause(until_ms);
        }
    }
}

/// The open windows of `pids`, front to back: in the window list as application windows, and known to
/// accessibility as windows. The list alone also holds windows that were never shown. `None` when
/// the list cannot be read.
pub fn open_windows<D: Desk + ?Sized>(desk: &mut D, pids: &[u32]) -> Option<Vec<CgWindow>> {
    let mut windows = desk.windows()?;
    windows.retain(|w| {
        pids.contains(&w.pid) && w.layer == 0 && w.bounds.width > 0.0 && w.bounds.height > 0.0
    });
    if windows.is_empty() {
        return Some(windows);
    }
    let listed: BTreeSet<(u32, u32)> = pids
        .iter()
        .flat_map(|pid| match desk.app_windows(*pid) {
            AppWindows::Listed(list) => list
                .into_iter()
                .filter(|w| w.role == "AXWindow")
                .filter_map(|w| Some((*pid, w.number?)))
                .collect(),
            AppWindows::Unsupported | AppWindows::Hung => Vec::new(),
        })
        .collect();
    windows.retain(|w| {
        listed.contains(&(w.pid, w.number))
            || (desk.elsewhere(w.number) && desk.reaches_window(w.pid, w.number))
    });
    Some(windows)
}
