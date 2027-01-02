//! The overlay as the session holds it: one renderer per look, started by the first lease or the first
//! path of the cursor that shows it, and started again after a fault.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use omo_computer_core::backend::cursor::{CursorSample, CursorSurface};
use omo_computer_core::backend::{BackendResult, Colour, Presence, PRESENCE_UNAVAILABLE};
use omo_computer_core::results::CursorTraceFrame;

use super::Renderer;
use crate::guard::GuardView;

/// What a surface is started with and keeps until it goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Look {
    pub colour: String,
    /// The chord its stop hint names.
    pub stop_chord: String,
}

/// A presence surface the cursor is drawn on as well. Neither method waits.
pub trait Surface: Presence {
    /// The newest sample replaces one that still waits.
    fn offer(&mut self, sample: &CursorSample);

    /// Moves the drawing on, and answers the latest sample shown since the last call.
    fn drawn(&mut self) -> Option<CursorTraceFrame>;
}

/// Where a presence surface comes from.
pub trait OverlaySource: Send + Sync {
    type Surface: Surface;

    /// Does not wait for the surface to come up: showing it does. `None` when it cannot be started.
    fn start(&self, look: &Look) -> Option<Self::Surface>;
}

/// The helper beside the engine.
pub struct Helper {
    pub guard: GuardView,
}

impl OverlaySource for Helper {
    type Surface = Renderer;

    fn start(&self, look: &Look) -> Option<Renderer> {
        Renderer::launch(&look.colour, &look.stop_chord, self.guard.clone()).ok()
    }
}

/// The surface that is there and the look it was started with.
struct Painted<P> {
    look: Look,
    surface: P,
    /// A lease shows its border on it.
    has_border: bool,
}

type Shown<P> = Arc<Mutex<Option<Painted<P>>>>;

/// The session's handle on the overlay. Its clones share one surface.
pub struct Overlay<S: OverlaySource> {
    source: Arc<S>,
    shown: Shown<S::Surface>,
    colour: Option<String>,
    stop_chord: String,
}

impl<S: OverlaySource> Clone for Overlay<S> {
    fn clone(&self) -> Self {
        Self {
            source: Arc::clone(&self.source),
            shown: Arc::clone(&self.shown),
            colour: self.colour.clone(),
            stop_chord: self.stop_chord.clone(),
        }
    }
}

impl<S: OverlaySource> Overlay<S> {
    pub fn new(source: S, stop_chord: &str) -> Self {
        Self {
            source: Arc::new(source),
            shown: Arc::default(),
            colour: None,
            stop_chord: stop_chord.to_owned(),
        }
    }

    pub fn set_stop_chord(&mut self, chord: &str) {
        chord.clone_into(&mut self.stop_chord);
    }

    fn look(&self) -> Option<Look> {
        Some(Look {
            colour: self.colour.clone()?,
            stop_chord: self.stop_chord.clone(),
        })
    }

    fn shown(&self) -> MutexGuard<'_, Option<Painted<S::Surface>>> {
        self.shown.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl<S: OverlaySource> Presence for Overlay<S> {
    fn set_colour(&mut self, colour: Colour) {
        let Colour { red, green, blue } = colour;
        self.colour = Some(format!("#{red:02x}{green:02x}{blue:02x}"));
    }

    fn is_up(&mut self) -> bool {
        self.shown()
            .as_mut()
            .is_some_and(|painted| painted.surface.is_up())
    }

    fn show(&mut self) -> BackendResult<()> {
        // The session names its colour before it shows anything.
        let look = self.look().ok_or(PRESENCE_UNAVAILABLE)?;
        let mut shown = self.shown();
        let kept = shown.take().filter(|painted| painted.look == look);
        let mut kept = kept.map(|painted| painted.surface);
        let is_up = kept.as_mut().is_some_and(Presence::is_up);
        let mut surface = kept
            .filter(|_| is_up)
            .or_else(|| self.source.start(&look))
            .ok_or(PRESENCE_UNAVAILABLE)?;
        surface.show()?;
        *shown = Some(Painted {
            look,
            surface,
            has_border: true,
        });
        Ok(())
    }

    fn hide(&mut self) -> BackendResult<()> {
        let mut shown = self.shown();
        let Some(painted) = shown.as_mut() else {
            return Ok(());
        };
        painted.has_border = false;
        let hidden = painted.surface.hide();
        if hidden.is_err() {
            *shown = None;
        }
        hidden
    }
}

impl<S: OverlaySource> CursorSurface for Overlay<S> {
    /// Keeps a surface of the same colour, whatever chord it names. A lease's own stays also when it was
    /// lost: another one without its border would hide from the session that the border is gone.
    fn begin(&mut self, colour: Colour) {
        self.set_colour(colour);
        let Some(look) = self.look() else {
            return;
        };
        let mut shown = self.shown();
        let is_kept = shown.as_mut().is_some_and(|painted| {
            painted.has_border || (painted.look.colour == look.colour && painted.surface.is_up())
        });
        if !is_kept {
            *shown = self.source.start(&look).map(|surface| Painted {
                look,
                surface,
                has_border: false,
            });
        }
    }

    fn offer(&mut self, sample: &CursorSample) {
        if let Some(painted) = self.shown().as_mut() {
            painted.surface.offer(sample);
        }
    }

    fn drawn(&mut self) -> Option<CursorTraceFrame> {
        let mut shown = self.shown();
        shown.as_mut().and_then(|painted| painted.surface.drawn())
    }

    fn clear(&mut self) {
        *self.shown() = None;
    }
}
