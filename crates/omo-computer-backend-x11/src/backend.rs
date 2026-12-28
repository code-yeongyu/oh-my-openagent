//! The X11 `Backend`: capture, background clicks, the stop listener, the user watch, the
//! accessibility tree and the agent's cursor over one display. Without a reachable display
//! everything refuses with nothing sent; the backend never connects to a display other than the
//! one `DISPLAY` names.
//!
//! There is no foreground route: `foreground()` and `presence()` keep their refusing defaults,
//! so no lease is ever granted and no call can take the user's focus.

mod cursor;
mod parts;
mod reads;
#[cfg(test)]
mod tests;

use omo_computer_core::ax::AxReader;
use omo_computer_core::backend::{
    refusing_capabilities, Backend, BackendClock, BackendResult, CaptureOptions, Delivered,
    EpochChange, EpochSource, FrameBytes, NoEpochSource, Refusal, Route, StopListener, TaggedInput,
    Target, WindowFilter, WindowList, DEFAULT_STOP_CHORD,
};
use omo_computer_core::capabilities::{
    Availability, BackgroundBasis, BackgroundReach, Capabilities, CaptureCapability, CaptureRoute,
    DeafReason, DeliveryMode, InputMode,
};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::frame::EpochReason;
use omo_computer_core::intervention::InterventionSource;
use omo_computer_core::observation::ImageMime;
use omo_computer_core::report::Platform;
use omo_computer_core::results::DisplayInfo;
use serde_json::Value;

pub use self::parts::accessibility_tree;
use self::parts::{heard, part, Parts};
pub use self::reads::Windows;
use self::reads::{list, Clock, Pending};
use crate::capture::server::XServer;
use crate::capture::{failed, png, X11Capture, X11Connection};
use crate::input::Listed;
use crate::monitors::MonitorReading;
use crate::raw::chord::StopKeys;
use crate::raw::hears_every_key;
use crate::raw::stop::{X11StopListener, DEAF};

/// The `OMO_COMPUTER_BACKEND` value that selects this backend.
pub const X11_BACKEND: &str = "x11";

fn no_display() -> Refusal {
    Refusal::new(EngineCode::Internal, Reason::NoDisplayServer)
}

pub struct X11Backend<S = X11Connection> {
    capture: Option<X11Capture<S>>,
    parts: Parts,
    /// Every window a listing showed, with the process it belonged to then.
    listed: Listed,
    chord: StopKeys,
    /// The monitors when the session last asked for changes.
    layout: Option<Vec<MonitorReading>>,
    clock: Clock,
    consent: Option<Value>,
}

impl X11Backend<X11Connection> {
    /// Connects to `display` when it is set; an unset or unreachable display leaves a backend
    /// that refuses. `session_bus` is the D-Bus address of the same desktop session: without it
    /// there is no accessibility tree, since a default bus may belong to another session.
    #[must_use]
    pub fn from_env(
        display: Option<&str>,
        gdk_scale: Option<&str>,
        session_bus: Option<&str>,
    ) -> Self {
        let connected = display
            .filter(|value| !value.is_empty())
            .and_then(|display| {
                let connection = part(
                    &format!("display {display}"),
                    X11Connection::connect(display),
                )?;
                Some((
                    X11Capture::new(connection, gdk_scale.map(str::to_owned)),
                    display,
                ))
            });
        match connected {
            Some((capture, display)) => {
                Self::with(Some(capture), Parts::live(display, gdk_scale, session_bus))
            }
            None => Self::with(None, Parts::default()),
        }
    }
}

impl<S: XServer> X11Backend<S> {
    fn with(capture: Option<X11Capture<S>>, parts: Parts) -> Self {
        let chord = StopKeys::parse(DEFAULT_STOP_CHORD)
            .unwrap_or_else(|| unreachable!("the default chord parses"));
        let hears = |capture: &X11Capture<S>| hears_every_key(capture.server());
        let parts = if capture.as_ref().is_none_or(hears) {
            parts
        } else {
            parts.deafened()
        };
        Self {
            capture,
            parts,
            listed: Listed::new(),
            chord,
            layout: None,
            clock: Clock::default(),
            consent: None,
        }
    }

    /// The consent view the host wrote. Without one the session reads and never acts.
    #[must_use]
    pub fn with_host_consent(mut self, view: Value) -> Self {
        self.consent = Some(view);
        self
    }

    /// `none` when no display is reachable, else `x11`.
    #[must_use]
    pub const fn display_server(&self) -> &'static str {
        if self.capture.is_some() {
            "x11"
        } else {
            "none"
        }
    }
}

impl<S: XServer> Backend for X11Backend<S> {
    fn capabilities(&self) -> Capabilities {
        let mut capabilities = refusing_capabilities();
        capabilities.backend = X11_BACKEND.to_owned();
        let Some(capture) = &self.capture else {
            capabilities.capture.reason = Some(Reason::NoDisplayServer.wire().to_owned());
            capabilities.window_capture.reason = Some(Reason::NoDisplayServer.wire().to_owned());
            return capabilities;
        };
        let available = Availability {
            available: true,
            reason: None,
        };
        let route = if capture.server().composite_available() {
            CaptureRoute::Composite
        } else {
            CaptureRoute::RootCrop
        };
        capabilities.display_count = capture.displays().map_or(0, |displays| {
            u32::try_from(displays.len()).unwrap_or(u32::MAX)
        });
        capabilities.capture = CaptureCapability {
            available: true,
            reason: None,
            route: Some(route),
        };
        capabilities.window_capture = available.clone();
        capabilities.observe = self.parts.tree.is_some();
        capabilities.stop_path.listener = "xi2-raw".to_owned();
        if self.parts.deaf {
            capabilities.stop_path.deaf = true;
            capabilities.stop_path.deaf_reason = Some(DeafReason::Xi2RawUnavailable);
        }
        if self.parts.is_unheard(self.clock.now_ms()) {
            capabilities.window_input.reason = Some(Reason::Deaf.wire().to_owned());
        } else if self.parts.pointer.is_some() {
            capabilities.delivery_modes = vec![DeliveryMode::Background];
            capabilities.window_input = available;
            capabilities.background_window_input = true;
            // X gives no receipt for a sent event: the route exists, delivery is not verified.
            capabilities.background_window_input_basis = BackgroundBasis::RouteAvailable;
            capabilities.background_reach = BackgroundReach::PointerOnly;
            capabilities.input_modes = vec![InputMode::Pointer];
        }
        capabilities
    }

    fn windows(&mut self, filter: &WindowFilter) -> BackendResult<WindowList> {
        let capture = self.capture.as_ref().ok_or_else(no_display)?;
        for (window, scale) in list(capture, &WindowFilter::default())? {
            self.listed.extend(reads::listed(&window, scale));
        }
        let windows = list(capture, filter)?
            .into_iter()
            .map(|(window, _)| window)
            .collect();
        Ok(WindowList {
            windows,
            truncated: false,
        })
    }

    fn displays(&mut self) -> BackendResult<Vec<DisplayInfo>> {
        self.capture.as_ref().ok_or_else(no_display)?.displays()
    }

    fn post_input(&mut self, input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        self.capture.as_ref().ok_or_else(no_display)?;
        let unsupported = Refusal::new(EngineCode::Internal, Reason::InputUnsupported);
        let pointer = self.parts.pointer.as_mut().ok_or(unsupported)?;
        heard(self.parts.watch.as_ref(), self.clock.now_ms())?;
        pointer.post(&input.event, &route, &self.listed)
    }

    fn capture(&mut self, target: &Target, options: &CaptureOptions) -> BackendResult<FrameBytes> {
        let capture = self.capture.as_ref().ok_or_else(no_display)?;
        let read = || capture.capture_frame(target, options);
        let mark = &mut self.parts.mark;
        let mut off_screen = || match mark {
            Some(mark) => mark.without(read),
            None => read(),
        };
        // A window's own pixels never hold the agent's cursor; a read of the screen would.
        let frame = match target {
            Target::Window(_) => match read()? {
                frame if frame.route == CaptureRoute::RootCrop => off_screen()?,
                frame => frame,
            },
            Target::Display(_) | Target::Desktop => off_screen()?,
        };
        let bytes = png(&frame.image).map_err(|error| failed(&error))?;
        Ok(FrameBytes {
            width: frame.image.width(),
            height: frame.image.height(),
            mime: ImageMime::Png,
            bytes,
            route: Some(frame.route),
            occluders_visible: Some(frame.occluders_visible),
            cursor: Some(frame.cursor),
        })
    }

    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        let none = Refusal::new(EngineCode::StopPathUnavailable, Reason::NoListener);
        let open = self.parts.raw.as_ref().ok_or(none)?;
        if self.parts.deaf {
            return Err(DEAF);
        }
        // A display that is up but gives no raw events cannot hear the user: deaf, which no
        // policy admits, and not merely absent.
        let raw = part("stop listener", open()).ok_or(DEAF)?;
        Ok(Box::new(X11StopListener::arm(raw, self.chord.clone())?))
    }

    fn set_stop_chord(&mut self, chord: Option<&str>) -> BackendResult<()> {
        self.chord = StopKeys::parse(chord.unwrap_or(DEFAULT_STOP_CHORD)).ok_or(DEAF)?;
        Ok(())
    }

    fn epoch_source(&mut self) -> Box<dyn EpochSource> {
        let Some(now) = self
            .capture
            .as_ref()
            .and_then(|capture| capture.readings().ok())
        else {
            return Box::new(NoEpochSource);
        };
        let before = self.layout.replace(now);
        let moved = before.is_some() && before != self.layout;
        Box::new(Pending(moved.then(|| EpochChange {
            reason: EpochReason::Display.wire().to_owned(),
        })))
    }

    fn intervention(&self) -> Option<&dyn InterventionSource> {
        self.capture
            .is_some()
            .then_some(self as &dyn InterventionSource)
    }

    fn ax_reader(&mut self) -> Option<&mut dyn AxReader> {
        self.parts
            .tree
            .as_mut()
            .map(|tree| tree.as_mut() as &mut dyn AxReader)
    }

    fn host_consent(&self) -> Option<Value> {
        self.consent.clone()
    }

    fn platform(&self) -> Option<Platform> {
        Some(Platform::X11)
    }

    fn clock(&self) -> Option<&dyn BackendClock> {
        Some(&self.clock)
    }
}
