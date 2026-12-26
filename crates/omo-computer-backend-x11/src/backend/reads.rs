//! The reads the session takes beside capture: the window list with its scales, what the user
//! does, whether a target still runs, the clock and display changes.

use std::time::{Duration, Instant};

use omo_computer_backend_atspi::{Extents, NativeWindow, WindowSource};
use omo_computer_core::backend::{
    BackendClock, BackendResult, EpochChange, EpochSource, WindowFilter,
};
use omo_computer_core::intervention::{InterventionSource, TargetLiveness, TargetState};
use omo_computer_core::listing::WindowInfo;
use omo_computer_core::session_state::SessionState;

use super::X11Backend;
use crate::capture::server::XServer;
use crate::capture::{failed, list_windows, parse_xid, X11Capture};
use crate::displays::display_id;
use crate::input::ListedWindow;
use omo_computer_backend_atspi::process::{process_facts, ClientProcess, ProcessFacts};

/// The listed windows, each with the device pixels per logical point its bounds are in.
pub fn list<S: XServer>(
    capture: &X11Capture<S>,
    filter: &WindowFilter,
) -> BackendResult<Vec<(WindowInfo, f64)>> {
    let clients = capture
        .server()
        .client_windows()
        .map_err(|error| failed(&error))?;
    let readings = capture.readings()?;
    let scale = |window: &WindowInfo| {
        let on = readings
            .iter()
            .find(|reading| display_id(&reading.monitor) == window.display);
        on.map_or(1.0, |reading| reading.scale)
    };
    let windows = list_windows(&clients, &readings, filter, &process_facts).windows;
    Ok(windows
        .into_iter()
        .map(|window| (scale(&window), window))
        .map(|(scale, window)| (window, scale))
        .collect())
}

/// What a click on `window` is checked against.
pub fn listed(window: &WindowInfo, scale: f64) -> Option<(u32, ListedWindow)> {
    let facts = ProcessFacts {
        start: window.identity.process_start,
        elevated: window.elevated,
    };
    let process = ClientProcess {
        pid: window.identity.pid,
        facts,
    };
    Some((window.identity.xid?, ListedWindow { process, scale }))
}

/// The accessibility tree's view of the window list, on a connection of its own.
pub struct Windows<S>(pub X11Capture<S>);

impl<S: XServer> WindowSource for Windows<S> {
    fn windows(&mut self) -> Vec<NativeWindow> {
        let windows = list(&self.0, &WindowFilter::default()).unwrap_or_default();
        windows
            .into_iter()
            .map(|(window, scale)| native(window, scale))
            .collect()
    }
}

fn native(window: WindowInfo, scale: f64) -> NativeWindow {
    #[allow(clippy::cast_possible_truncation)]
    let device = |logical: f64| (logical * scale).round() as i32;
    let bounds = window.bounds;
    NativeWindow {
        id: window.id,
        object: None,
        app: window.app,
        pid: window.identity.pid,
        process_start: window.identity.process_start,
        title: window.title,
        focused: window.focused,
        bounds: Extents {
            x: device(bounds.x),
            y: device(bounds.y),
            width: device(bounds.width),
            height: device(bounds.height),
        },
        scale,
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Clock(Instant);

impl Default for Clock {
    fn default() -> Self {
        Self(Instant::now())
    }
}

impl BackendClock for Clock {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.0.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn wait_ms(&self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

/// At most one change, found when the source was asked for.
pub struct Pending(pub Option<EpochChange>);

impl EpochSource for Pending {
    fn next_change(&mut self) -> BackendResult<Option<EpochChange>> {
        Ok(self.0.take())
    }
}

impl<S: XServer> InterventionSource for X11Backend<S> {
    fn frontmost_pid(&self) -> Option<u32> {
        self.parts.watch.as_ref()?.borrow_mut().front()
    }

    fn last_user_input_ms(&self, pid: u32) -> Option<u64> {
        self.parts
            .watch
            .as_ref()?
            .borrow_mut()
            .last_input(pid, self.clock.now_ms())
    }

    fn target_liveness(&self, window: &str) -> Option<TargetLiveness> {
        let ClientProcess { pid, facts } = self.listed.get(&parse_xid(window)?)?.process;
        // Start 0 is a process that could not be read when it was listed: nothing to compare.
        let exited = facts.start != 0 && process_facts(pid).start != facts.start;
        exited.then_some(TargetLiveness {
            state: TargetState::Exited,
            pid,
            exit_code: None,
            signal: None,
        })
    }

    fn session_state(&self) -> Option<SessionState> {
        None
    }
}
