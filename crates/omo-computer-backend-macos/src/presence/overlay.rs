//! The overlay as the session holds it: one renderer per colour, started by the first lease that
//! shows it and started again after a fault.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use omo_computer_core::backend::{
    BackendResult, Colour, Presence, DEFAULT_STOP_CHORD, PRESENCE_UNAVAILABLE,
};

use super::Renderer;
use crate::guard::GuardView;

/// Where the presence surface of a colour comes from.
pub trait OverlaySource: Send + Sync {
    type Surface: Presence;

    /// `None` when it cannot be started.
    fn start(&self, colour: &str) -> Option<Self::Surface>;
}

/// The helper beside the engine.
pub struct Helper {
    pub guard: GuardView,
}

impl OverlaySource for Helper {
    type Surface = Renderer;

    fn start(&self, colour: &str) -> Option<Renderer> {
        Renderer::open(colour, DEFAULT_STOP_CHORD, self.guard.clone()).ok()
    }
}

/// The surface that is shown and the colour it was started in.
type Shown<P> = Arc<Mutex<Option<(String, P)>>>;

/// The session's handle on the overlay. Its clones share one surface.
pub struct Overlay<S: OverlaySource> {
    source: Arc<S>,
    shown: Shown<S::Surface>,
    colour: Option<String>,
}

impl<S: OverlaySource> Clone for Overlay<S> {
    fn clone(&self) -> Self {
        Self {
            source: Arc::clone(&self.source),
            shown: Arc::clone(&self.shown),
            colour: self.colour.clone(),
        }
    }
}

impl<S: OverlaySource> Overlay<S> {
    pub fn new(source: S) -> Self {
        Self {
            source: Arc::new(source),
            shown: Arc::default(),
            colour: None,
        }
    }

    fn shown(&self) -> MutexGuard<'_, Option<(String, S::Surface)>> {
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
        let colour = self.colour.clone().ok_or(PRESENCE_UNAVAILABLE)?;
        let mut shown = self.shown();
        let kept = shown.take().filter(|(painted, _)| *painted == colour);
        let mut kept = kept.map(|(_, surface)| surface);
        let is_up = kept.as_mut().is_some_and(Presence::is_up);
        let mut surface = kept
            .filter(|_| is_up)
            .or_else(|| self.source.start(&colour))
            .ok_or(PRESENCE_UNAVAILABLE)?;
        surface.show()?;
        *shown = Some((colour, surface));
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
