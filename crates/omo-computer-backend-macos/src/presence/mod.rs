//! The overlay: the agent's mark, and the border and stop hint of a foreground lease.
//!
//! One AppKit helper process (`native/omo-computer-presence-helper.m`) owns one panel per
//! display for the whole session. The panels are never hidden for a capture: a flicker would
//! show the user an agent that is not there. Capture leaves them out instead, because it
//! excludes every window of the engine's direct children and proves it
//! ([`crate::capture::exclusion`]).
//!
//! The caller samples the motion plan on its own clock and calls [`Renderer::draw`] once per
//! sample. Only an acknowledged sample is a trace frame. After any fault the helper is killed and
//! reaped, and the renderer refuses until a new one is opened: a half-trusted overlay is none.

mod client;
mod fault;
mod overlay;
#[cfg(all(test, unix))]
mod tests;
mod wire;

pub use fault::PresenceFault;
pub use overlay::{Helper, Look, Overlay, OverlaySource};

use std::collections::BTreeMap;
use std::process::Command;
use std::time::Duration;

use omo_computer_core::backend::{BackendResult, Presence};
use omo_computer_core::results::{CursorTraceAction, CursorTraceFrame};

use crate::guard::GuardView;
use client::Client;
use wire::{Panel, Reply, Request, Update};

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
}

impl Renderer {
    /// Starts the helper beside the engine and shows its empty panels. `colour` is the open
    /// generation's palette colour, `stop_chord` the chord the lease hint names.
    ///
    /// # Errors
    /// A [`PresenceFault`] when the helper does not start or a panel is not a passive overlay.
    pub fn open(colour: &str, stop_chord: &str, guard: GuardView) -> Result<Self, PresenceFault> {
        let engine = std::env::current_exe().map_err(|_| PresenceFault::NotStarted)?;
        let mut command = Command::new(engine.with_file_name(HELPER_NAME));
        Self::start(&mut command, colour, stop_chord, LIMITS, guard)
    }

    fn start(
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
        };
        renderer.send(Update::Start {
            colour,
            stop: stop_chord,
            look,
        })?;
        Ok(renderer)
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
        let panel = self.panels.get(&display);
        if !panel.is_some_and(|panel| panel.contains(x, y)) {
            return Err(PresenceFault::OffDisplay);
        }
        self.mark = Some(Mark { display, x, y });
        self.send(Update::Draw {
            display,
            x,
            y,
            action,
        })?;
        Ok(CursorTraceFrame {
            t_ms: self.time_ms,
            x,
            y,
            display: display.to_string(),
            action,
        })
    }

    fn lease(&mut self, active: bool) -> Result<(), PresenceFault> {
        self.leased = active;
        self.send(Update::Lease { active })
    }

    fn send(&mut self, update: Update<'_>) -> Result<(), PresenceFault> {
        let accepted = self.exchange(update);
        if accepted.is_err() {
            self.client = None;
            self.panels.clear();
        }
        accepted
    }

    fn exchange(&mut self, update: Update<'_>) -> Result<(), PresenceFault> {
        let client = self.client.as_ref().ok_or(PresenceFault::HelperGone)?;
        let starting = matches!(update, Update::Start { .. });
        let limit = match update {
            Update::Start { .. } => self.limits.start,
            Update::Draw { .. } | Update::Lease { active: true } => self.limits.update,
            Update::Lease { active: false } => self.limits.hide,
        };
        let seq = self.seq + 1;
        let reply = client.call(&Request { seq, update }, limit, &self.guard)?;
        if reply.pid != client.pid()
            || reply.seq != seq
            || reply.time_ms < self.time_ms
            || reply.lease != self.leased
        {
            return Err(PresenceFault::Protocol);
        }
        let panels = wire::panels(&reply.panels)?;
        if !starting && panels != self.panels {
            return Err(PresenceFault::Surface);
        }
        if !self.shows(&reply) {
            return Err(PresenceFault::Mark);
        }
        self.panels = panels;
        self.seq = seq;
        self.time_ms = reply.time_ms;
        Ok(())
    }

    /// Whether the helper drew the current mark, and only that.
    fn shows(&self, reply: &Reply) -> bool {
        match (self.mark, &reply.mark) {
            (None, None) => true,
            (Some(sent), Some(drawn)) => {
                drawn.display == sent.display
                    && drawn.colour == self.colour
                    && (drawn.x - sent.x).abs() <= 0.5
                    && (drawn.y - sent.y).abs() <= 0.5
            }
            (Some(_), None) | (None, Some(_)) => false,
        }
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
