//! The macOS `Backend`: capture, accessibility, the background pointer and key routes, the
//! foreground lease with its input, its guard and its overlay, behind the session's one trait.
//!
//! Input needs the user's consent, which the session reads from the file the host names.

mod aim;
mod automation;
mod capabilities;
mod desktop;
pub mod host;
mod inputs;
mod launcher;
mod lease;
mod typing;

#[cfg(target_os = "macos")]
mod os;
#[cfg(test)]
mod tests;
mod watch;

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::sync::Arc;

use omo_computer_core::ax::{AxActor, AxReader};
use omo_computer_core::backend::cancel::Cancel;
use omo_computer_core::backend::cursor::CursorSurface;
use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::backend::launcher::AppLauncher;
use omo_computer_core::backend::{
    Backend, BackendClock, BackendResult, CaptureOptions, Delivered, FrameBytes, Holds, InputEvent,
    PermissionProbe, Presence, Route, SettleSource, StopListener, TaggedInput, Target,
    WindowFilter, WindowList, WindowRouteFacts,
};
use omo_computer_core::capabilities::Capabilities;
use omo_computer_core::intervention::{InterventionSource, TextDelivery};
use omo_computer_core::listing::{AppInfo, CodeIdentity};
use omo_computer_core::params::Point;
use omo_computer_core::report::Platform;
use omo_computer_core::results::{Diagnosis, DisplayInfo};
use serde_json::Value;

use crate::apps::seam::Bundle;
use crate::capture::Capturer;
use crate::foreground::MacForeground;
use crate::guard::{GuardView, MacInputGuard, StopPath, STOP_CHORD};
use crate::permissions::accessibility_report;
use crate::presence::Overlay;
use automation::Automation;
use inputs::Inputs;
use lease::Lease;

pub use desktop::{Desktop, Pieces};
use desktop::{DesktopInputs, DesktopLease};
use host::Host;

#[cfg(target_os = "macos")]
pub use os::{open, Live};

/// The `OMO_COMPUTER_BACKEND` value that selects this backend, and the name it reports.
pub const MACOS_BACKEND: &str = "macos";

pub struct MacBackend<D: Desktop> {
    /// A read of a window's Space needs the seam mutably, and the route ladder asks for one from a
    /// shared backend.
    capture: RefCell<Capturer<D::Capture>>,
    ax: Automation<D::Ax, D::Host>,
    inputs: DesktopInputs<D>,
    lease: Option<DesktopLease<D>>,
    overlay: Overlay<D::Overlay>,
    guard: GuardView,
    stop: StopPath<D::Taps>,
    host: Arc<D::Host>,
    /// The process of every window listed so far: what a window that is gone belonged to.
    owners: BTreeMap<String, (u32, u64)>,
    /// The applications the last search answered: only one of them can be opened.
    found: Vec<(AppInfo, Bundle)>,
    /// When the lease's own input last went into the global stream.
    sent_ms: Cell<Option<u64>>,
    consent: Option<Value>,
}

impl<D: Desktop> MacBackend<D> {
    /// `guard` is the input guard the session gets.
    #[must_use]
    pub fn assemble(pieces: Pieces<D>, guard: &MacInputGuard<D::Taps>) -> Self {
        let host = Arc::new(pieces.host);
        let inputs = Inputs::new(pieces.pointer, pieces.keys, pieces.front);
        let visits = pieces.visits;
        let lease = pieces.desk.map(|desk| Lease {
            desktop: MacForeground::new(desk, visits),
            inputs: inputs.clone(),
        });
        Self {
            capture: RefCell::new(pieces.capture),
            ax: Automation::new(pieces.ax, Arc::clone(&host)),
            inputs,
            lease,
            overlay: Overlay::new(pieces.overlay, STOP_CHORD),
            guard: guard.view(),
            stop: guard.stop_path(),
            host,
            owners: BTreeMap::new(),
            found: Vec::new(),
            sent_ms: Cell::new(None),
            consent: None,
        }
    }

    /// The consent view the host wrote. Without one the session reads and never acts.
    #[must_use]
    pub fn with_host_consent(mut self, view: Value) -> Self {
        self.consent = Some(view);
        self
    }
}

impl<D: Desktop> Backend for MacBackend<D> {
    fn watch_cancel(&mut self, cancel: Cancel) {
        self.guard.watch_cancel(cancel);
    }

    fn capabilities(&self) -> Capabilities {
        self.read_capabilities()
    }

    fn windows(&mut self, filter: &WindowFilter) -> BackendResult<WindowList> {
        let list = self.capture.borrow_mut().windows(filter)?;
        for window in &list.windows {
            let owner = (window.identity.pid, window.identity.process_start);
            self.owners.insert(window.id.clone(), owner);
        }
        Ok(list)
    }

    fn displays(&mut self) -> BackendResult<Vec<DisplayInfo>> {
        self.capture.borrow_mut().displays()
    }

    fn capture(&mut self, target: &Target, options: &CaptureOptions) -> BackendResult<FrameBytes> {
        self.capture.borrow_mut().capture(target, options)
    }

    fn post_input(&mut self, input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        if let InputEvent::Text(text) = &input.event {
            let typed = self.type_text(text, &route, input.tag, &mut |_| false);
            return typed.refusal.map_or(
                Ok(Delivered {
                    count: typed.sent,
                    of: typed.of,
                }),
                Err,
            );
        }
        let to = self.to(&route, matches!(input.event, InputEvent::Key { .. }))?;
        let sent = self.inputs.post(&to, input);
        self.note_sent(&to);
        sent
    }

    fn post_text(
        &mut self,
        text: &str,
        route: Route,
        tag: u64,
        interrupt: &mut dyn FnMut(&mut dyn Backend) -> bool,
    ) -> TextDelivery {
        self.type_text(text, &route, tag, interrupt)
    }

    fn probe_permissions(&self) -> PermissionProbe {
        self.host.permissions()
    }

    fn diagnose(&self) -> Option<Diagnosis> {
        let mut diagnosis = self.host.diagnose();
        let grants = self.host.permissions();
        for (name, state) in [
            ("accessibility", grants.accessibility),
            ("input", grants.input),
        ] {
            let report = accessibility_report(state);
            diagnosis.permissions.insert(name.to_owned(), report);
        }
        diagnosis.stop_path = self.stop_path_capability();
        diagnosis.host_faults = self.host_faults(grants);
        Some(diagnosis)
    }

    fn foreground(&mut self) -> Option<&mut dyn Foreground> {
        self.lease
            .as_mut()
            .map(|lease| lease as &mut dyn Foreground)
    }

    fn launcher(&mut self) -> Option<&mut dyn AppLauncher> {
        Some(self)
    }

    fn presence(&mut self) -> Option<Box<dyn Presence>> {
        Some(Box::new(self.overlay.clone()))
    }

    fn cursor(&mut self) -> Option<&mut dyn CursorSurface> {
        Some(&mut self.overlay)
    }

    fn holds(&mut self) -> Box<dyn Holds> {
        Box::new(self.inputs.clone())
    }

    fn intervention(&self) -> Option<&dyn InterventionSource> {
        Some(self)
    }

    fn ax_reader(&mut self) -> Option<&mut dyn AxReader> {
        Some(&mut self.ax)
    }

    fn ax_actor(&mut self) -> Option<&mut dyn AxActor> {
        Some(&mut self.ax)
    }

    fn settle_source(&mut self) -> Option<Box<dyn SettleSource>> {
        Some(Box::new(self.ax.clone()))
    }

    /// `None` for code that is not signed, or whose signature cannot be read or no longer holds: the
    /// session then knows it by its path alone and says so.
    fn code_identity(&self, pid: u32) -> Option<CodeIdentity> {
        let start = self.host.process_start(pid)?;
        let identity = self.host.signature(pid).identity()?;
        // Another process may have taken the pid meanwhile.
        (self.host.process_start(pid) == Some(start)).then_some(identity)
    }

    fn executable_path(&self, pid: u32) -> Option<String> {
        self.host.executable_path(pid)
    }

    fn platform(&self) -> Option<Platform> {
        Some(Platform::Macos)
    }

    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        Ok(Box::new(self.stop.listen(Arc::clone(&self.host) as _)))
    }

    /// The border names the chord to the user.
    fn set_stop_chord(&mut self, chord: Option<&str>) -> BackendResult<()> {
        let chord = chord.unwrap_or(STOP_CHORD);
        self.stop.set_chord(chord)?;
        self.overlay.set_stop_chord(chord);
        Ok(())
    }

    fn host_consent(&self) -> Option<Value> {
        self.consent.clone()
    }

    fn clock(&self) -> Option<&dyn BackendClock> {
        Some(self.host.as_ref())
    }

    fn window_route_facts(&self, window: &str, points: &[Point]) -> WindowRouteFacts {
        self.inputs.facts(window, self.placement(window), points)
    }
}
