//! The overlay: the agent's mark, and the border and stop hint of a foreground lease.
//!
//! One AppKit helper process (`native/omo-computer-presence-helper.m`) owns one panel per
//! display for the whole session. The panels are never hidden for a capture: a flicker would
//! show the user an agent that is not there. Capture leaves them out instead, because it
//! excludes every window of the engine's direct children and proves it
//! ([`crate::capture::exclusion`]).
//!
//! The session samples its motion plan and offers each sample ([`Surface::offer`]). That never waits:
//! a sample the helper has no time for gives way to the next one, and a lease's border waits for the
//! sample before it. Only an acknowledged sample is a trace frame. After any fault the helper is killed
//! and reaped, and the renderer refuses until a new one is started: a half-trusted overlay is none.

mod client;
mod exchange;
mod fault;
mod overlay;
#[cfg(all(test, unix))]
mod sample_tests;
#[cfg(all(test, unix))]
mod tests;
mod wire;

pub use fault::PresenceFault;
pub use overlay::{Helper, Look, Overlay, OverlaySource, Surface};

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use omo_computer_core::backend::cursor::CursorSample;
use omo_computer_core::backend::{BackendResult, Presence};
use omo_computer_core::env::PRESENCE_HELPER_SEAM;
use omo_computer_core::results::{CursorTraceAction, CursorTraceFrame};

use crate::guard::GuardView;
use crate::helper_path::helper_path;
use client::Client;
use exchange::Owed;
use wire::{Panel, Update};

pub const HELPER_NAME: &str = "omo-computer-presence-helper";

const LOOK: &str = include_str!("../../../omo-computer-session/src/presence/cursor-look.json");

/// How long the helper may take to answer before it counts as hung. A late answer is only a late
/// frame, so the limit is far above one refresh.
#[derive(Clone, Copy)]
struct Limits {
    start: Duration,
    update: Duration,
    /// The end of a lease waits for nobody: a helper this late is killed, and its border with it.
    hide: Duration,
}

const LIMITS: Limits = Limits {
    start: Duration::from_secs(10),
    update: Duration::from_secs(2),
    hide: Duration::from_millis(100),
};

/// The mark's hotspot in backing pixels of its display.
#[derive(Clone, Copy)]
struct Mark {
    display: u32,
    x: f64,
    y: f64,
}

pub struct Renderer {
    client: Option<Client>,
    guard: GuardView,
    limits: Limits,
    colour: String,
    panels: BTreeMap<u32, Panel>,
    seq: u64,
    time_ms: u64,
    leased: bool,
    mark: Option<Mark>,
    owed: Option<Owed>,
    /// The newest sample the helper had no time for yet.
    waiting: Option<CursorSample>,
    /// The sample acknowledged last, until somebody takes it.
    frame: Option<CursorTraceFrame>,
}

/// Where this engine starts its helper from. `None` when this process cannot say where it runs from.
pub(crate) fn path() -> Option<PathBuf> {
    helper_path(HELPER_NAME, PRESENCE_HELPER_SEAM)
}

impl Renderer {
    /// Starts the helper beside the engine and shows its empty panels. `colour` is the open
    /// generation's palette colour, `stop_chord` the chord the lease hint names.
    ///
    /// # Errors
    /// A [`PresenceFault`] when the helper does not start or a panel is not a passive overlay.
    pub fn open(colour: &str, stop_chord: &str, guard: GuardView) -> Result<Self, PresenceFault> {
        Self::launch(colour, stop_chord, guard)?.started()
    }

    /// As [`Self::open`], without waiting for the panels: the first update that waits also waits for
    /// them, and a sample offered before they are there is drawn once they are.
    ///
    /// # Errors
    /// A [`PresenceFault`] when the helper does not start.
    pub fn launch(colour: &str, stop_chord: &str, guard: GuardView) -> Result<Self, PresenceFault> {
        let mut command = Command::new(path().ok_or(PresenceFault::NotStarted)?);
        Self::begin(&mut command, colour, stop_chord, LIMITS, guard)
    }

    fn begin(
        command: &mut Command,
        colour: &str,
        stop_chord: &str,
        limits: Limits,
        guard: GuardView,
    ) -> Result<Self, PresenceFault> {
        let look: serde_json::Value =
            serde_json::from_str(LOOK).map_err(|_| PresenceFault::Protocol)?;
        let palette = look["sessionColours"].as_array();
        if !palette.is_some_and(|palette| palette.iter().any(|entry| entry == colour)) {
            return Err(PresenceFault::UnknownColour);
        }
        let mut renderer = Self {
            client: Some(Client::spawn(command)?),
            guard,
            limits,
            colour: colour.to_owned(),
            panels: BTreeMap::new(),
            seq: 0,
            time_ms: 0,
            leased: false,
            mark: None,
            owed: None,
            waiting: None,
            frame: None,
        };
        renderer.post(Update::Start {
            colour,
            stop: stop_chord,
            look,
        })?;
        Ok(renderer)
    }

    fn started(mut self) -> Result<Self, PresenceFault> {
        self.answer()?;
        Ok(self)
    }

    /// The running helper; `None` once a fault retired it.
    #[must_use]
    pub fn helper_pid(&self) -> Option<u32> {
        self.client.as_ref().map(Client::pid)
    }

    /// The panel's `CGWindowID` per display. Capture must keep listing windows itself: this map
    /// is what the helper says, not what the window server shows.
    #[must_use]
    pub fn windows(&self) -> BTreeMap<u32, u32> {
        let window = |(display, panel): (&u32, &Panel)| (*display, panel.window);
        self.panels.iter().map(window).collect()
    }

    /// Draws one sample with the hotspot at `x`, `y` in backing pixels of `display`, and returns
    /// it as the trace frame.
    ///
    /// # Errors
    /// [`PresenceFault::OffDisplay`] sends nothing and keeps the overlay. Every other fault
    /// retires it.
    pub fn draw(
        &mut self,
        display: u32,
        x: f64,
        y: f64,
        action: CursorTraceAction,
    ) -> Result<CursorTraceFrame, PresenceFault> {
        if self.client.is_none() {
            return Err(PresenceFault::HelperGone);
        }
        if !self.covers(display, x, y) {
            return Err(PresenceFault::OffDisplay);
        }
        self.send(Update::Draw {
            display,
            x,
            y,
            action,
        })?;
        self.frame.take().ok_or(PresenceFault::Mark)
    }

    fn covers(&self, display: u32, x: f64, y: f64) -> bool {
        let panel = self.panels.get(&display);
        panel.is_some_and(|panel| panel.contains(x, y))
    }

    fn lease(&mut self, active: bool) -> Result<(), PresenceFault> {
        self.send(Update::Lease { active })
    }
}

/// The lease shows and hides its border and stop hint. The mark stays until the renderer drops.
impl Presence for Renderer {
    fn is_up(&mut self) -> bool {
        self.client.as_mut().is_some_and(Client::is_running)
    }

    fn show(&mut self) -> BackendResult<()> {
        Ok(self.lease(true)?)
    }

    fn hide(&mut self) -> BackendResult<()> {
        Ok(self.lease(false)?)
    }
}

impl Surface for Renderer {
    fn offer(&mut self, sample: &CursorSample) {
        if self.client.is_some() {
            self.waiting = Some(sample.clone());
        }
    }

    fn drawn(&mut self) -> Option<CursorTraceFrame> {
        if self.advance().is_err() {
            self.retire();
        }
        self.frame.take()
    }
}
