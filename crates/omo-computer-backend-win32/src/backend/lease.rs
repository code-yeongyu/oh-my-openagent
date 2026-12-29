//! The foreground lease as the assembly hands it out: it acts under the tag its guard was armed
//! with, and never on a window above the engine's reach.

use std::sync::{Arc, Mutex, PoisonError};

use omo_computer_core::backend::foreground::{Foreground, Origin, Visit};
use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_core::backend::{BackendResult, Delivered, InputEvent, Refusal, TaggedInput};
use omo_computer_core::error::EngineCode;

use super::host::{Aim, Host};
use crate::foreground::desk::Window;
use crate::guard::UserInput;

/// Windows drops what this engine sends to a process above it, and says nothing.
const OUT_OF_REACH: Refusal = Refusal::bare(EngineCode::PermissionDenied);

/// The lease of a desktop and the input it sends.
pub trait LeaseSurface: Foreground + Send {
    /// The tag of the input the lease needs for itself.
    fn set_tag(&mut self, tag: u64);

    /// The user's input as the lease's guard hears it.
    fn listen(&mut self, user_input: Box<dyn UserInput>);

    /// # Errors
    /// The input did not go out whole.
    fn post(&mut self, input: &TaggedInput) -> BackendResult<Delivered>;
}

/// The session's tag, from the guard it arms to the lease that guard judges.
#[derive(Debug, Clone, Default)]
pub(super) struct SharedTag(Arc<Mutex<Option<u64>>>);

impl SharedTag {
    fn get(&self) -> Option<u64> {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn set(&self, tag: Option<u64>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = tag;
    }
}

/// The input guard to install in the session the backend serves.
pub struct LeaseGuard<G> {
    guard: G,
    tag: SharedTag,
}

impl<G> LeaseGuard<G> {
    pub(super) const fn new(guard: G, tag: SharedTag) -> Self {
        Self { guard, tag }
    }
}

impl<G: InputGuard> InputGuard for LeaseGuard<G> {
    fn arm(&mut self, policy: GuardPolicy) -> BackendResult<()> {
        self.tag.set(policy.engine_tag);
        self.guard.arm(policy)
    }

    fn poll(&mut self) -> BackendResult<Option<GuardSignal>> {
        self.guard.poll()
    }

    fn disarm(&mut self) -> Option<GuardSignal> {
        self.guard.disarm()
    }
}

pub(super) struct Lease<S, H> {
    surface: S,
    host: Arc<H>,
    tag: SharedTag,
}

impl<S: LeaseSurface, H: Host> Lease<S, H> {
    pub(super) const fn new(surface: S, host: Arc<H>, tag: SharedTag) -> Self {
        Self { surface, host, tag }
    }

    /// The lease under the tag its guard lets through.
    pub(super) fn tagged(&mut self) -> &mut Self {
        if let Some(tag) = self.tag.get() {
            self.surface.set_tag(tag);
        }
        self
    }

    /// # Errors
    /// `PermissionDenied` with nothing sent when the input would land above the engine's reach.
    pub(super) fn post(&mut self, input: &TaggedInput) -> BackendResult<Delivered> {
        let receiver = aim(&input.event).and_then(|aim| self.host.receiver(aim));
        if receiver.is_some_and(|window| self.host.is_elevated(window)) {
            return Err(OUT_OF_REACH);
        }
        self.surface.post(input)
    }
}

/// Where an event acts. A move acts on nothing yet, and a release has to go out wherever the
/// pointer or the focus is now.
const fn aim(event: &InputEvent) -> Option<Aim> {
    match event {
        InputEvent::Button { down: true, .. } | InputEvent::Scroll { .. } => Some(Aim::Pointer),
        InputEvent::Key { down: true, .. } | InputEvent::Text(_) => Some(Aim::Keyboard),
        InputEvent::PointerMove(_)
        | InputEvent::Button { down: false, .. }
        | InputEvent::Key { down: false, .. } => None,
    }
}

impl<S: LeaseSurface, H: Host> Foreground for Lease<S, H> {
    fn origin(&mut self) -> BackendResult<Origin> {
        self.surface.origin()
    }

    fn enter(&mut self, window: &str) -> BackendResult<Visit> {
        if Window::parse(window).is_some_and(|window| self.host.is_elevated(window)) {
            return Err(OUT_OF_REACH);
        }
        self.surface.enter(window)
    }

    fn restore(&mut self, observed: &Origin, desired: &Origin) -> BackendResult<Origin> {
        self.surface.restore(observed, desired)
    }

    fn release_held(&mut self) {
        self.surface.release_held();
    }
}
