//! The selected desktop service shares the compositor layout, presence and epoch source.

mod capture;
pub(crate) mod command;
mod grim;
mod offered;
mod reads;
mod seat;

use std::path::Path;
use std::sync::Arc;

use omo_computer_backend_atspi::{AtspiTree, LiveBus, Toplevels};
use omo_computer_core::ax::AxReader;
use omo_computer_core::backend::{
    Backend, BackendClock, BackendResult, CaptureOptions, Delivered, EpochChange, EpochSource,
    FrameBytes, Presence, Refusal, Route, StopListener, TaggedInput, Target, WindowFilter,
    WindowList, WindowRouteFacts, DEFAULT_STOP_CHORD,
};
use omo_computer_core::capabilities::Capabilities;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::frame::EpochReason;
use omo_computer_core::intervention::InterventionSource;
use omo_computer_core::params::Point;
use omo_computer_core::report::Platform;
use omo_computer_core::results::DisplayInfo;
use serde_json::Value;

use self::reads::{Clock, Pending};
use self::seat::{Seat, Service};
use crate::portal::shortcuts::trigger;
use crate::portal::CALL;
use crate::screens::Border;
use crate::stop::{PortalStop, DEAF};
use crate::sway;
use crate::windows::{Desktop, TreeWindows, Windows};

/// The `OMO_COMPUTER_BACKEND` value that selects this backend.
pub const WAYLAND_BACKEND: &str = "wayland";

pub(crate) const NO_DISPLAY: Refusal = Refusal::new(EngineCode::Internal, Reason::NoDisplayServer);
/// Wayland has no way to send input to one window.
const NO_TARGETING: Refusal = Refusal::new(
    EngineCode::BackgroundUnavailable,
    Reason::WaylandWindowTargeting,
);
const NO_INPUT: Refusal = Refusal::new(EngineCode::Internal, Reason::InputUnsupported);

pub struct WaylandBackend {
    seat: Option<Seat>,
    windows: Windows,
    tree: Option<Box<dyn AxReader + Send>>,
    /// The stop chord as the portal spells it.
    chord: String,
    clock: Clock,
    /// The consent view the host wrote. None reaches the engine yet, and without one the session
    /// reads and never acts.
    consent: Option<Value>,
}

impl WaylandBackend {
    /// Connects to the compositor `display` names under `runtime` and to the bus at
    /// `session_bus`. Without both there is a backend that refuses; no default display or bus is
    /// tried, since either may belong to another desktop.
    #[must_use]
    pub fn from_env(
        display: Option<&str>,
        runtime: Option<&str>,
        session_bus: Option<&str>,
    ) -> Self {
        Self::from_session(display, runtime, session_bus, None)
    }

    /// A matching sway IPC peer needs neither a portal nor a session bus.
    #[must_use]
    pub fn from_session(
        display: Option<&str>,
        runtime: Option<&str>,
        session_bus: Option<&str>,
        sway_socket: Option<&str>,
    ) -> Self {
        let given =
            |value: Option<&str>| value.filter(|value| !value.is_empty()).map(str::to_owned);
        let (display, bus) = (given(display), given(session_bus));
        // An absolute display stands on its own; any other is a name in the runtime directory.
        let path = display.and_then(|display| {
            let path = Path::new(&display);
            let path = if path.is_absolute() {
                path.to_owned()
            } else {
                Path::new(&given(runtime)?).join(path)
            };
            Some(path)
        });
        let connect = || {
            crate::deadline::Deadline::start()
                .connect(path.as_ref()?)
                .ok()
        };
        if let Some(seat) = sway_socket
            .filter(|s| !s.is_empty())
            .and_then(|s| Seat::sway(connect()?, path.clone()?, Path::new(s)))
        {
            let tree = bus.and_then(|address| {
                let Service::Sway(native) = &seat.service else {
                    return None;
                };
                let windows = sway::listing::TreeWindows(Arc::clone(&native.ipc));
                Some(Box::new(AtspiTree::new(LiveBus::new(address), windows))
                    as Box<dyn AxReader + Send>)
            });
            return Self::with(Some(seat), None, tree);
        }
        let socket = connect();
        let seat = socket
            .zip(bus.as_deref())
            .and_then(|(socket, bus)| Seat::open(socket, bus, CALL));
        let Some((seat, bus)) = seat.zip(bus) else {
            return Self::with(None, None, None);
        };
        let desktop = || Toplevels::new(LiveBus::new(bus.clone()));
        let tree = AtspiTree::new(LiveBus::new(bus.clone()), TreeWindows(desktop()));
        Self::with(Some(seat), Some(Box::new(desktop())), Some(Box::new(tree)))
    }

    fn with(
        seat: Option<Seat>,
        desktop: Option<Box<dyn Desktop>>,
        tree: Option<Box<dyn AxReader + Send>>,
    ) -> Self {
        Self {
            seat,
            windows: Windows::new(desktop),
            tree,
            chord: trigger(DEFAULT_STOP_CHORD).expect("default portal chord"),
            clock: Clock::default(),
            consent: None,
        }
    }

    fn seat(&self) -> BackendResult<&Seat> {
        self.seat.as_ref().ok_or(NO_DISPLAY)
    }
}

impl Backend for WaylandBackend {
    fn capabilities(&self) -> Capabilities {
        offered::capabilities(self)
    }

    fn windows(&mut self, filter: &WindowFilter) -> BackendResult<WindowList> {
        let ipc = match &self.seat.as_ref().ok_or(NO_DISPLAY)?.service {
            Service::Sway(native) => Some(native.ipc.as_ref() as &dyn sway::SwayIpc),
            Service::Portal(_) => None,
        };
        self.windows.list(filter, ipc)
    }

    fn active_display_requires_window_list(&self) -> bool {
        matches!(
            self.seat.as_ref().map(|seat| &seat.service),
            Some(Service::Sway(_))
        )
    }

    fn displays(&mut self) -> BackendResult<Vec<DisplayInfo>> {
        Ok(self.seat()?.screens.displays())
    }

    fn capture(&mut self, target: &Target, options: &CaptureOptions) -> BackendResult<FrameBytes> {
        capture::capture(self.seat.as_mut().ok_or(NO_DISPLAY)?, target, options, None)
    }

    fn capture_display(
        &mut self,
        target: &Target,
        options: &CaptureOptions,
        plan: &mut omo_computer_core::frame::Composite,
    ) -> BackendResult<FrameBytes> {
        capture::capture(
            self.seat.as_mut().ok_or(NO_DISPLAY)?,
            target,
            options,
            Some(plan),
        )
    }

    fn post_input(&mut self, _input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        self.seat()?;
        Err(match route {
            Route::Ax | Route::BackgroundWindow { .. } | Route::BackgroundPid { .. } => {
                NO_TARGETING
            }
            Route::ForegroundHid => NO_INPUT,
        })
    }

    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        // Sway binding events do not distinguish physical keys from injected ones.
        let Some(Seat {
            service: Service::Portal(portal),
            link,
            ..
        }) = &self.seat
        else {
            return Err(Refusal::new(
                EngineCode::StopPathUnavailable,
                Reason::NoListener,
            ));
        };
        Ok(Box::new(PortalStop::arm(
            Arc::clone(link),
            Arc::clone(portal),
            &self.chord,
        )?))
    }

    fn set_stop_chord(&mut self, chord: Option<&str>) -> BackendResult<()> {
        if matches!(
            self.seat.as_ref().map(|s| &s.service),
            Some(Service::Sway(_))
        ) {
            return Err(DEAF);
        }
        self.chord = trigger(chord.unwrap_or(DEFAULT_STOP_CHORD)).ok_or(DEAF)?;
        Ok(())
    }

    fn epoch_source(&mut self) -> Box<dyn EpochSource> {
        let changed = self
            .seat
            .as_ref()
            .is_some_and(|seat| std::mem::take(&mut seat.link.lock().screen_changed));
        Box::new(Pending(changed.then(|| EpochChange {
            reason: EpochReason::Display.wire().to_owned(),
        })))
    }

    /// The border, where the compositor lets a program keep one above the windows.
    fn presence(&mut self) -> Option<Box<dyn Presence>> {
        let seat = self.seat.as_ref()?;
        if matches!(seat.service, Service::Sway(_)) {
            return None;
        }
        let screens = &seat.screens;
        screens
            .can_mark()
            .then(|| Box::new(Border(Arc::clone(screens))) as Box<dyn Presence>)
    }

    fn intervention(&self) -> Option<&dyn InterventionSource> {
        self.seat
            .is_some()
            .then_some(self as &dyn InterventionSource)
    }

    fn ax_reader(&mut self) -> Option<&mut dyn AxReader> {
        let tree = self.tree.as_mut()?;
        Some(tree.as_mut() as &mut dyn AxReader)
    }

    fn executable_path(&self, pid: u32) -> Option<String> {
        let path = omo_computer_backend_atspi::process::executable(pid)?;
        path.into_os_string().into_string().ok()
    }

    fn host_consent(&self) -> Option<Value> {
        self.consent.clone()
    }

    fn platform(&self) -> Option<Platform> {
        Some(Platform::Wayland)
    }

    fn clock(&self) -> Option<&dyn BackendClock> {
        Some(&self.clock)
    }

    fn window_route_facts(&self, _window: &str, _points: &[Point]) -> WindowRouteFacts {
        WindowRouteFacts {
            unaddressable: true,
            ..WindowRouteFacts::default()
        }
    }
}

#[cfg(test)]
mod tests;
