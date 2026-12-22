//! The macOS `Backend`: capture, accessibility, the background pointer and key routes, the
//! foreground lease with its input, its guard and its overlay, behind the session's one trait.
//!
//! It has no stop listener of its own: input needs the host's relay and the host's consent view.

mod automation;
mod capabilities;
pub mod host;
mod inputs;
mod lease;

#[cfg(target_os = "macos")]
mod os;
#[cfg(test)]
mod tests;
mod watch;

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::sync::Arc;

use omo_computer_core::ax::AxReader;
use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::backend::{
    Backend, BackendClock, BackendResult, CaptureOptions, Delivered, FrameBytes, Holds, InputEvent,
    PermissionProbe, Presence, Refusal, Route, SettleSource, TaggedInput, Target, WindowFilter,
    WindowList, WindowRouteFacts,
};
use omo_computer_core::capabilities::Capabilities;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::intervention::{scalars, InterventionSource, TextDelivery};
use omo_computer_core::params::Point;
use omo_computer_core::report::Platform;
use omo_computer_core::results::{Diagnosis, DisplayInfo};
use serde_json::Value;

use crate::ax::seam::AxServer;
use crate::capture::placement;
use crate::capture::seam::CaptureOs;
use crate::capture::Capturer;
use crate::foreground::seam::Desk;
use crate::foreground::{MacForeground, SpaceVisits};
use crate::guard::GuardView;
use crate::hid::{ForegroundInput, HidOs};
use crate::keys::seam::{KeyDesk, KeyTarget};
use crate::keys::KeyRoute;
use crate::pointer::seam::PointerOs;
use crate::pointer::BackgroundPointer;
use crate::presence::{Overlay, OverlaySource};
use automation::Automation;
use host::Host;
use inputs::{Aimed, Inputs, To};
use lease::Lease;

#[cfg(target_os = "macos")]
pub use os::{open, Live};

/// The `OMO_COMPUTER_BACKEND` value that selects this backend, and the name it reports.
pub const MACOS_BACKEND: &str = "macos";

/// The chord a Mac stops the agent with when the user configured none.
const STOP_CHORD: &str = "ctrl+opt+cmd+escape";

/// The Mac the backend is assembled over.
pub trait Desktop: 'static {
    type Capture: CaptureOs;
    type Ax: AxServer + 'static;
    type Pointer: PointerOs + 'static;
    type Keys: KeyDesk + Send + 'static;
    type Front: HidOs + 'static;
    type Desk: Desk + Send;
    type Overlay: OverlaySource + 'static;
    type Host: Host;
}

/// The parts one Mac has. A route whose private symbols did not resolve is `None`, and what it would
/// do is refused.
pub struct Pieces<D: Desktop> {
    pub capture: Capturer<D::Capture>,
    pub ax: D::Ax,
    pub pointer: Option<BackgroundPointer<D::Pointer>>,
    pub keys: Option<KeyRoute<D::Keys>>,
    pub front: Option<ForegroundInput<D::Front>>,
    pub desk: Option<D::Desk>,
    pub visits: SpaceVisits,
    pub overlay: D::Overlay,
    pub host: D::Host,
}

type DesktopInputs<D> =
    Inputs<<D as Desktop>::Pointer, <D as Desktop>::Keys, <D as Desktop>::Front>;
type DesktopLease<D> = Lease<
    <D as Desktop>::Desk,
    <D as Desktop>::Pointer,
    <D as Desktop>::Keys,
    <D as Desktop>::Front,
>;

pub struct MacBackend<D: Desktop> {
    /// A read of a window's Space needs the seam mutably, and the route ladder asks for one from a
    /// shared backend.
    capture: RefCell<Capturer<D::Capture>>,
    ax: Automation<D::Ax, D::Host>,
    inputs: DesktopInputs<D>,
    lease: Option<DesktopLease<D>>,
    overlay: Overlay<D::Overlay>,
    guard: GuardView,
    host: Arc<D::Host>,
    /// The process of every window listed so far: what a window that is gone belonged to.
    owners: BTreeMap<String, (u32, u64)>,
    /// When the lease's own input last went into the global stream.
    sent_ms: Cell<Option<u64>>,
    consent: Option<Value>,
}

impl<D: Desktop> MacBackend<D> {
    /// `guard` is the view of the input guard the session gets.
    #[must_use]
    pub fn assemble(pieces: Pieces<D>, guard: GuardView) -> Self {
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
            guard,
            host,
            owners: BTreeMap::new(),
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

    fn aim(&self, window: &str) -> Aimed {
        let mut capture = self.capture.borrow_mut();
        let number: Option<u32> = window.parse().ok();
        let space = number.and_then(|number| {
            placement::read(capture.os_mut(), std::iter::once(number)).remove(&number)
        });
        let listed = capture.os_mut().window_list().unwrap_or_default();
        let owner = listed.into_iter().find(|w| Some(w.number) == number);
        Aimed {
            window: window.to_owned(),
            placement: space.unwrap_or_default().placement,
            keys: owner.map(|w| KeyTarget {
                pid: w.pid,
                window: w.number,
            }),
        }
    }

    fn to(&self, route: &Route) -> BackendResult<To> {
        match route {
            Route::ForegroundHid => Ok(To::Front),
            Route::BackgroundWindow { window } => Ok(To::Window(self.aim(window))),
            Route::Ax | Route::BackgroundPid { .. } => {
                Err(Refusal::new(EngineCode::Internal, Reason::InputUnsupported))
            }
        }
    }

    /// Types character by character. `interrupt` is asked before every one after the first.
    fn type_text(
        &mut self,
        text: &str,
        route: &Route,
        tag: u64,
        interrupt: &mut dyn FnMut(&mut dyn Backend) -> bool,
    ) -> TextDelivery {
        let mut delivery = TextDelivery {
            sent: 0,
            of: scalars(text),
            refusal: None,
            interrupted: false,
        };
        let to = match self.to(route) {
            Ok(to) => to,
            Err(refusal) => {
                delivery.refusal = Some(refusal);
                return delivery;
            }
        };
        for character in text.chars() {
            if delivery.sent > 0 && interrupt(self) {
                delivery.interrupted = true;
                break;
            }
            let sent = self.inputs.character(&to, character, tag);
            self.note_sent(&to);
            if let Err(refusal) = sent {
                delivery.refusal = Some(refusal);
                break;
            }
            delivery.sent += 1;
        }
        self.inputs.text_ended();
        delivery
    }

    fn note_sent(&self, to: &To) {
        match to {
            To::Front => self.sent_ms.set(Some(self.host.now_ms())),
            To::Window(_) => {}
        }
    }
}

impl<D: Desktop> Backend for MacBackend<D> {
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
        let to = self.to(&route)?;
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
        Some(self.host.diagnose())
    }

    fn foreground(&mut self) -> Option<&mut dyn Foreground> {
        self.lease
            .as_mut()
            .map(|lease| lease as &mut dyn Foreground)
    }

    fn presence(&mut self) -> Option<Box<dyn Presence>> {
        Some(Box::new(self.overlay.clone()))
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

    fn settle_source(&mut self) -> Option<Box<dyn SettleSource>> {
        Some(Box::new(self.ax.clone()))
    }

    fn executable_path(&self, pid: u32) -> Option<String> {
        self.host.executable_path(pid)
    }

    fn platform(&self) -> Option<Platform> {
        Some(Platform::Macos)
    }

    /// Nothing here listens for the chord: `stop_listener` says so, and the host that relays the
    /// chord is the stop path. The border names it to the user.
    fn set_stop_chord(&mut self, chord: Option<&str>) -> BackendResult<()> {
        self.overlay.set_stop_chord(chord.unwrap_or(STOP_CHORD));
        Ok(())
    }

    fn host_consent(&self) -> Option<Value> {
        self.consent.clone()
    }

    fn clock(&self) -> Option<&dyn BackendClock> {
        Some(self.host.as_ref())
    }

    fn window_route_facts(&self, window: &str, points: &[Point]) -> WindowRouteFacts {
        self.inputs.facts(&self.aim(window), points)
    }
}
