//! The windows as the accessibility bus lists them. Wayland tells a program nothing about other
//! programs' windows, so they have an owner, a title and the focus, and no place.

use std::collections::BTreeMap;

use omo_computer_backend_atspi::process::{executable, process_facts};
use omo_computer_backend_atspi::{
    BusError, Extents, LiveBus, NativeWindow, Toplevel, Toplevels, WindowSource,
};
use omo_computer_core::backend::{BackendResult, Refusal, WindowFilter, WindowList};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::{Placement, Rect, WindowIdentity, WindowInfo};
use omo_computer_core::untrusted::UntrustedText;

/// The desktop's window list; the accessibility bus, or a scripted one.
pub trait Desktop: Send {
    /// # Errors
    /// The list cannot be read.
    fn list(&mut self) -> BackendResult<(Vec<Toplevel>, bool)>;
}

impl Desktop for Toplevels<LiveBus> {
    fn list(&mut self) -> BackendResult<(Vec<Toplevel>, bool)> {
        Self::list(self).map_err(|error| match error {
            BusError::NoBus => Refusal::new(EngineCode::AxUnsupported, Reason::NotOnBus),
            BusError::Timeout | BusError::Failed(_) => Refusal::bare(EngineCode::AxFailed),
        })
    }
}

fn id(window: &Toplevel) -> String {
    format!("{}{}", window.object.bus, window.object.path)
}

pub struct Windows {
    desktop: Option<Box<dyn Desktop>>,
    /// The process behind every window a listing showed, with its start.
    owners: BTreeMap<String, (u32, u64)>,
}

impl Windows {
    pub fn new(desktop: Option<Box<dyn Desktop>>) -> Self {
        Self {
            desktop,
            owners: BTreeMap::new(),
        }
    }

    pub fn list(
        &mut self,
        filter: &WindowFilter,
        ipc: Option<&dyn crate::sway::SwayIpc>,
    ) -> BackendResult<WindowList> {
        let (mut windows, truncated) = if let Some(ipc) = ipc {
            (crate::sway::listing::list(ipc)?, false)
        } else {
            let (toplevels, truncated) = self
                .desktop
                .as_mut()
                .ok_or(crate::backend::NO_DISPLAY)?
                .list()?;
            let focus = focus(&toplevels);
            (
                toplevels
                    .into_iter()
                    .map(|window| info(window, focus.as_deref()))
                    .collect(),
                truncated,
            )
        };
        for window in &windows {
            let owner = (window.identity.pid, window.identity.process_start);
            self.owners.insert(window.id.clone(), owner);
        }
        let has = |text: &str, part: &Option<String>| {
            part.as_ref()
                .is_none_or(|part| text.to_lowercase().contains(&part.to_lowercase()))
        };
        windows.retain(|window| {
            has(&window.app, &filter.app)
                && has(&window.title, &filter.title)
                && filter.pid.is_none_or(|pid| pid == window.identity.pid)
        });
        for (z, window) in (0..).zip(&mut windows) {
            window.z = z;
        }
        Ok(WindowList { windows, truncated })
    }

    pub fn owner(&self, window: &str) -> Option<(u32, u64)> {
        self.owners.get(window).copied()
    }
}

/// The one window that has the keyboard; `None` when none says so, or more than one does.
fn focus(windows: &[Toplevel]) -> Option<String> {
    let mut active = windows.iter().filter(|window| window.active);
    let one = active.next()?;
    active.next().is_none().then(|| id(one))
}

fn info(window: Toplevel, focus: Option<&str>) -> WindowInfo {
    let id = id(&window);
    let facts = process_facts(window.pid);
    // The program file names the app: the name a window gives itself could be any other app's.
    let app_key = executable(window.pid)
        .and_then(|path| Some(path.file_name()?.to_string_lossy().into_owned()))
        .unwrap_or_else(|| window.app.clone());
    WindowInfo {
        focused: focus == Some(id.as_str()),
        id,
        identity: WindowIdentity {
            window_number: None,
            hwnd: None,
            xid: None,
            pid: window.pid,
            process_start: facts.start,
        },
        app: window.app,
        app_key,
        title: window.title,
        bounds: Rect {
            x: 0.0,
            y: 0.0,
            width: 0.0,
            height: 0.0,
        },
        display: String::new(),
        is_on_screen: !window.minimized,
        space: None,
        placement: Placement::Unknown,
        in_use: false,
        minimized: window.minimized,
        elevated: facts.elevated,
        z: 0,
        observation: UntrustedText,
    }
}

/// The same list as the accessibility tree asks for it.
pub struct TreeWindows(pub Toplevels<LiveBus>);

impl WindowSource for TreeWindows {
    fn windows(&mut self) -> Vec<NativeWindow> {
        let (windows, _) = self.0.list().unwrap_or_default();
        let focus = focus(&windows);
        let native = |window: Toplevel| NativeWindow {
            focused: focus.as_deref() == Some(id(&window).as_str()),
            id: id(&window),
            object: Some(window.object),
            process_start: process_facts(window.pid).start,
            app: window.app,
            pid: window.pid,
            title: window.title,
            bounds: Extents {
                x: 0,
                y: 0,
                width: 0,
                height: 0,
            },
            scale: 1.0,
        };
        windows.into_iter().map(native).collect()
    }
}

#[cfg(test)]
mod tests {
    use omo_computer_backend_atspi::ObjectId;

    use super::*;

    #[test]
    fn two_windows_that_both_claim_the_focus_leave_it_unknown() {
        let window = |path: &str, active| Toplevel {
            object: ObjectId {
                bus: ":1.7".to_owned(),
                path: path.to_owned(),
            },
            pid: 1,
            app: "editor".to_owned(),
            title: path.to_owned(),
            active,
            minimized: false,
        };
        let one = focus(&[window("/a", false), window("/b", true)]);
        assert_eq!(one.as_deref(), Some(":1.7/b"));
        assert_eq!(focus(&[window("/a", true), window("/b", true)]), None);
    }
}
