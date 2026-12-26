//! The Windows `Backend`: capture, UI Automation, the foreground lease with its guard and its
//! presence surface, and the window list, behind the session's one trait.
//!
//! The engine does not offer it yet. It hands the session no consent view and no stop listener,
//! so a session over it reads the desktop and sends nothing.

mod automation;
pub mod host;
mod lease;
pub mod listing;

#[cfg(windows)]
mod os;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::sync::Arc;

use omo_computer_core::ax::AxReader;
use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::backend::{
    unknown_session_state, Backend, BackendClock, BackendResult, CaptureOptions, Delivered,
    FrameBytes, PermissionProbe, Presence, Refusal, Route, SettleSource, TaggedInput, Target,
    WindowFilter, WindowList,
};
use omo_computer_core::capabilities::{Capabilities, DeliveryMode, InputMode};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::intervention::{
    InterventionSource, TargetLiveness, TargetState, TextDelivery,
};
use omo_computer_core::report::Platform;
use omo_computer_core::results::{DisplayInfo, PermissionState};
use omo_computer_core::session_state::SessionState;

use crate::capture::seam::CaptureOs;
use crate::capture::Capturer;
use crate::foreground::desk::Window;
use crate::foreground::text;
use crate::guard::HearsTheUser;
use crate::uia::seam::UiaServer;
use automation::Automation;
use host::{Aim, Host};
use lease::{Lease, SharedTag};

pub use lease::{LeaseGuard, LeaseSurface};
#[cfg(windows)]
pub use os::{open, Live};

/// The name this backend reports.
pub const WIN32_BACKEND: &str = "win32";

/// The Windows the backend is assembled over.
pub trait Desktop: 'static {
    type Capture: CaptureOs;
    type Uia: UiaServer + 'static;
    type Surface: LeaseSurface;
    type Host: Host;
}

pub struct Pieces<D: Desktop> {
    pub capture: D::Capture,
    /// `None` when the UI Automation client did not start: no reads and no settle.
    pub uia: Option<D::Uia>,
    pub surface: D::Surface,
    pub host: D::Host,
}

pub struct Win32Backend<D: Desktop> {
    capture: Capturer<D::Capture>,
    uia: Option<Automation<D::Uia, D::Host>>,
    lease: Lease<D::Surface, D::Host>,
    host: Arc<D::Host>,
    /// The process of every window listed so far: what a window that is gone belonged to.
    owners: BTreeMap<Window, (u32, u64)>,
}

/// The backend, and the guard to install in the session that serves it.
#[must_use]
pub fn assemble<D: Desktop, G: HearsTheUser>(
    mut pieces: Pieces<D>,
    guard: G,
) -> (Win32Backend<D>, LeaseGuard<G>) {
    let tag = SharedTag::default();
    pieces.surface.listen(guard.user_input());
    let host = Arc::new(pieces.host);
    let backend = Win32Backend {
        capture: Capturer::new(pieces.capture),
        uia: pieces
            .uia
            .map(|server| Automation::new(server, Arc::clone(&host))),
        lease: Lease::new(pieces.surface, Arc::clone(&host), tag.clone()),
        host,
        owners: BTreeMap::new(),
    };
    (backend, LeaseGuard::new(guard, tag))
}

impl<D: Desktop> Backend for Win32Backend<D> {
    fn capabilities(&self) -> Capabilities {
        let mut capabilities = self.capture.capabilities();
        WIN32_BACKEND.clone_into(&mut capabilities.backend);
        capabilities.window_input = capabilities.window_capture.clone();
        if capabilities.capture.available {
            capabilities.display_count =
                u32::try_from(self.host.monitors().len()).unwrap_or(u32::MAX);
            capabilities.delivery_modes = vec![DeliveryMode::Foreground];
            capabilities.input_modes = vec![InputMode::Pointer, InputMode::Keyboard];
            capabilities.observe = self.uia.is_some();
            capabilities.settle = self.uia.is_some();
        }
        capabilities
    }

    fn windows(&mut self, filter: &WindowFilter) -> BackendResult<WindowList> {
        let windows = self.host.windows();
        for window in &windows {
            if let Some(process) = &window.process {
                self.owners
                    .insert(window.window, (window.pid, process.start));
            }
        }
        let front = self.host.receiver(Aim::Keyboard);
        Ok(listing::list(
            &windows,
            &self.host.monitors(),
            front,
            filter,
        ))
    }

    fn displays(&mut self) -> BackendResult<Vec<DisplayInfo>> {
        self.capture.displays()
    }

    fn capture(&mut self, target: &Target, options: &CaptureOptions) -> BackendResult<FrameBytes> {
        self.capture.capture(target, options)
    }

    fn post_input(&mut self, input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        match route {
            Route::ForegroundHid => self.lease.post(input),
            Route::Ax | Route::BackgroundWindow { .. } | Route::BackgroundPid { .. } => {
                Err(Refusal::new(EngineCode::Internal, Reason::InputUnsupported))
            }
        }
    }

    fn post_text(
        &mut self,
        text: &str,
        route: Route,
        tag: u64,
        interrupt: &mut dyn FnMut(&mut dyn Backend) -> bool,
    ) -> TextDelivery {
        text::post_text(
            self,
            text,
            &mut |backend, event| {
                let event = event.clone();
                backend.post_input(&TaggedInput { event, tag }, route.clone())
            },
            &mut |backend| interrupt(backend),
        )
    }

    /// Windows asks the user for none of these; a service has no desktop to use them on.
    fn probe_permissions(&self) -> PermissionProbe {
        let state = if self.capture.capabilities().capture.available {
            PermissionState::Granted
        } else {
            PermissionState::Denied
        };
        PermissionProbe {
            capture: state,
            input: state,
            accessibility: state,
        }
    }

    fn foreground(&mut self) -> Option<&mut dyn Foreground> {
        Some(self.lease.tagged())
    }

    fn presence(&mut self) -> Option<Box<dyn Presence>> {
        Some(self.host.presence())
    }

    fn intervention(&self) -> Option<&dyn InterventionSource> {
        Some(self)
    }

    fn ax_reader(&mut self) -> Option<&mut dyn AxReader> {
        self.uia.as_mut().map(|uia| uia as &mut dyn AxReader)
    }

    fn settle_source(&mut self) -> Option<Box<dyn SettleSource>> {
        self.uia
            .clone()
            .map(|uia| Box::new(uia) as Box<dyn SettleSource>)
    }

    fn executable_path(&self, pid: u32) -> Option<String> {
        self.host.executable_path(pid)
    }

    fn platform(&self) -> Option<Platform> {
        Some(Platform::Windows)
    }

    fn clock(&self) -> Option<&dyn BackendClock> {
        Some(self.host.as_ref())
    }
}

impl<D: Desktop> InterventionSource for Win32Backend<D> {
    fn frontmost_pid(&self) -> Option<u32> {
        let front = self.host.receiver(Aim::Keyboard)?;
        self.host.owner(front)
    }

    /// Windows tells when the last input was, not whose. Only the lease's guard tells the user's
    /// from the engine's, and it ends the lease by itself.
    fn last_user_input_ms(&self, _pid: u32) -> Option<u64> {
        None
    }

    fn target_liveness(&self, window: &str) -> Option<TargetLiveness> {
        let window = Window::parse(window)?;
        let (pid, start) = *self.owners.get(&window)?;
        let state = if !self.host.is_running(pid, start) {
            TargetState::Exited
        } else if self.host.is_hung(window) {
            TargetState::Unresponsive
        } else {
            return None;
        };
        Some(TargetLiveness {
            state,
            pid,
            exit_code: None,
            signal: None,
        })
    }

    fn session_state(&self) -> Option<SessionState> {
        Some(SessionState {
            session_active: self.host.session_active(),
            sampled_at: self.host.now_ms(),
            ..unknown_session_state()
        })
    }
}
