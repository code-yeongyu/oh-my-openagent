//! The overlay as the session holds it: one renderer per look, started by the first lease that
//! shows it and started again after a fault.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use omo_computer_core::backend::{BackendResult, Colour, Presence, PRESENCE_UNAVAILABLE};

use super::Renderer;
use crate::guard::GuardView;

/// What a surface is started with and keeps until it goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Look {
    pub colour: String,
    /// The chord its stop hint names.
    pub stop_chord: String,
}

/// Where a presence surface comes from.
pub trait OverlaySource: Send + Sync {
    type Surface: Presence;

    /// `None` when it cannot be started.
    fn start(&self, look: &Look) -> Option<Self::Surface>;
}

/// The helper beside the engine.
pub struct Helper {
    pub guard: GuardView,
}

impl OverlaySource for Helper {
    type Surface = Renderer;

    fn start(&self, look: &Look) -> Option<Renderer> {
        Renderer::open(&look.colour, &look.stop_chord, self.guard.clone()).ok()
    }
}

/// The surface that is shown and the look it was started with.
type Shown<P> = Arc<Mutex<Option<(Look, P)>>>;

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

    fn shown(&self) -> MutexGuard<'_, Option<(Look, S::Surface)>> {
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
            .is_some_and(|(_, surface)| surface.is_up())
    }

    fn show(&mut self) -> BackendResult<()> {
        // The session names its colour before it shows anything.
        let look = Look {
            colour: self.colour.clone().ok_or(PRESENCE_UNAVAILABLE)?,
            stop_chord: self.stop_chord.clone(),
        };
        let mut shown = self.shown();
        let kept = shown.take().filter(|(painted, _)| *painted == look);
        let mut kept = kept.map(|(_, surface)| surface);
        let is_up = kept.as_mut().is_some_and(Presence::is_up);
        let mut surface = kept
            .filter(|_| is_up)
            .or_else(|| self.source.start(&look))
            .ok_or(PRESENCE_UNAVAILABLE)?;
        surface.show()?;
        *shown = Some((look, surface));
        Ok(())
    }

    fn hide(&mut self) -> BackendResult<()> {
        let mut shown = self.shown();
        let Some((_, surface)) = shown.as_mut() else {
            return Ok(());
        };
        let hidden = surface.hide();
        if hidden.is_err() {
            *shown = None;
        }
        hidden
    }
}
