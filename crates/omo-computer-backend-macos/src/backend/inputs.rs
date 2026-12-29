//! The three input routes of one session behind one handle: the background pointer, the background
//! keys and the lease's own input. The session sends through it, and whatever ends a send releases
//! what is still down through a clone of it.

use std::sync::{mpsc, Arc, Mutex, MutexGuard, PoisonError};

use omo_computer_core::backend::{
    BackendResult, Delivered, Holds, InputEvent, Refusal, TaggedInput, WindowRouteFacts,
};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Placement;
use omo_computer_core::params::Point;

use crate::hid::{ForegroundInput, HidOs};
use crate::keys::keymap;
use crate::keys::seam::{KeyDesk, KeyTarget};
use crate::keys::KeyRoute;
use crate::pointer::seam::PointerOs;
use crate::pointer::{Address, BackgroundPointer};

const UNSUPPORTED: Refusal = Refusal::new(EngineCode::Internal, Reason::InputUnsupported);
const NO_POINTER: Refusal = Refusal::new(EngineCode::BackgroundUnavailable, Reason::PointerHw);
/// Keys to a window nobody proved to be in sight are unmeasured, as clicks are.
const NO_KEYS: Refusal = Refusal::new(EngineCode::BackgroundUnavailable, Reason::KeyRouteUnproven);

/// A window an input goes to in the background, as it is at the time of the input.
#[derive(Debug, Clone)]
pub(super) struct Aimed {
    pub window: String,
    pub placement: Placement,
    pub owner: Owner,
}

/// Whose window it is, which only a key asks.
#[derive(Debug, Clone, Copy)]
pub(super) enum Owner {
    /// Not looked up: the input is no key.
    Unasked,
    /// The window is not listed.
    Gone,
    Of(KeyTarget),
}

/// Where one input goes.
#[derive(Debug, Clone)]
pub(super) enum To {
    Window(Aimed),
    Front,
}

/// The modifiers of a background click. They are pressed after the pointer move and go out as the
/// flags of the click: a key event would need the keyboard, and the click does not.
#[derive(Debug, Clone, Default)]
struct Click {
    is_open: bool,
    modifiers: Vec<keymap::Key>,
}

impl Click {
    fn flags(&self) -> u64 {
        self.modifiers.iter().fold(0, |flags, key| flags | key.flag)
    }

    /// Whether `key` belongs to the click. The last modifier up ends it.
    fn takes(&mut self, key: keymap::Key, down: bool) -> bool {
        if !self.is_open || key.flag == 0 {
            return false;
        }
        if down {
            self.modifiers.push(key);
            return true;
        }
        let Some(index) = self.modifiers.iter().position(|held| *held == key) else {
            return false;
        };
        self.modifiers.remove(index);
        self.is_open = !self.modifiers.is_empty();
        true
    }
}

struct Routes<P: PointerOs, K: KeyDesk, H> {
    pointer: Option<BackgroundPointer<P>>,
    keys: Option<KeyRoute<K>>,
    front: Option<ForegroundInput<H>>,
    click: Click,
}

pub(super) struct Inputs<P: PointerOs, K: KeyDesk, H> {
    routes: Arc<Mutex<Routes<P, K, H>>>,
}

impl<P: PointerOs, K: KeyDesk, H> Clone for Inputs<P, K, H> {
    fn clone(&self) -> Self {
        Self {
            routes: Arc::clone(&self.routes),
        }
    }
}

/// Which routes this Mac has.
#[derive(Debug, Clone, Copy)]
pub(super) struct Present {
    pub pointer: bool,
    pub keys: bool,
    pub front: bool,
}

impl<P: PointerOs, K: KeyDesk, H: HidOs> Inputs<P, K, H> {
    pub fn new(
        pointer: Option<BackgroundPointer<P>>,
        keys: Option<KeyRoute<K>>,
        front: Option<ForegroundInput<H>>,
    ) -> Self {
        Self {
            routes: Arc::new(Mutex::new(Routes {
                pointer,
                keys,
                front,
                click: Click::default(),
            })),
        }
    }

    #[cfg(test)]
    pub fn pointer<T>(&self, read: impl FnOnce(&P) -> T) -> T {
        read(self.lock().pointer.as_ref().expect("pointer").os())
    }

    #[cfg(test)]
    pub fn typed<T>(&self, read: impl FnOnce(&K) -> T) -> T {
        read(self.lock().keys.as_ref().expect("keys").desk())
    }

    #[cfg(test)]
    pub fn typed_mut<T>(&self, use_it: impl FnOnce(&mut K) -> T) -> T {
        use_it(self.lock().keys.as_mut().expect("keys").desk_mut())
    }

    #[cfg(test)]
    pub fn front<T>(&self, use_it: impl FnOnce(&mut H) -> T) -> T {
        use_it(self.lock().front.as_mut().expect("front").os_mut())
    }

    fn lock(&self) -> MutexGuard<'_, Routes<P, K, H>> {
        self.routes.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn present(&self) -> Present {
        let routes = self.lock();
        Present {
            pointer: routes.pointer.is_some(),
            keys: routes.keys.is_some(),
            front: routes.front.is_some(),
        }
    }

    pub fn facts(&self, window: &str, placement: Placement, points: &[Point]) -> WindowRouteFacts {
        let routes = self.lock();
        let address = Address {
            window,
            placement,
            modifiers: 0,
        };
        let facts = routes
            .pointer
            .as_ref()
            .map(|p| p.route_facts(&address, points));
        WindowRouteFacts {
            key_primeable: routes.keys.is_some() && placement == Placement::Current,
            ..facts.unwrap_or_default()
        }
    }

    /// One input that is no text.
    ///
    /// # Errors
    /// The route's refusal.
    pub fn post(&self, to: &To, input: &TaggedInput) -> BackendResult<Delivered> {
        let mut routes = self.lock();
        match to {
            To::Front => routes.front.as_mut().ok_or(UNSUPPORTED)?.post(input),
            To::Window(aimed) => routes.post(aimed, input),
        }
    }

    /// One character of a text. The routes are free between two, so that a stop can release them.
    ///
    /// # Errors
    /// The route's refusal, with the character not sent.
    pub fn character(&self, to: &To, character: char, tag: u64) -> BackendResult<()> {
        let mut routes = self.lock();
        match to {
            To::Front => routes
                .front
                .as_mut()
                .ok_or(UNSUPPORTED)?
                .character(character, tag),
            To::Window(aimed) => {
                let target = aimed.key_target()?;
                let keys = routes.keys.as_mut().ok_or(NO_KEYS)?;
                keys.character(target, character, tag)
            }
        }
    }

    /// The text is over: a background keyboard goes back unless the call still holds a key.
    pub fn text_ended(&self) {
        if let Some(keys) = &mut self.lock().keys {
            keys.finish_unless_held();
        }
    }

    /// Releases everything on every route; `false` when something could not be released.
    pub fn release_all(&self) -> bool {
        let mut routes = self.lock();
        routes.click = Click::default();
        let mut is_released = true;
        if let Some(pointer) = &mut routes.pointer {
            let (done, up) = mpsc::channel();
            pointer.release(done);
            is_released &= up.try_recv().is_ok();
        }
        if let Some(keys) = &mut routes.keys {
            is_released &= keys.release_all();
        }
        if let Some(front) = &mut routes.front {
            is_released &= front.release();
        }
        is_released
    }
}

impl Owner {
    fn target(self) -> BackendResult<KeyTarget> {
        match self {
            Self::Unasked => Err(NO_KEYS),
            Self::Gone => Err(Refusal::bare(EngineCode::WindowNotFound)),
            Self::Of(target) => Ok(target),
        }
    }
}

impl Aimed {
    fn key_target(&self) -> BackendResult<KeyTarget> {
        match self.placement {
            Placement::Current => self.owner.target(),
            Placement::Other | Placement::Unknown => Err(NO_KEYS),
        }
    }
}

impl<P: PointerOs, K: KeyDesk, H> Routes<P, K, H> {
    fn post(&mut self, to: &Aimed, input: &TaggedInput) -> BackendResult<Delivered> {
        if let InputEvent::Key { key, down } = &input.event {
            let named = keymap::key(key).ok_or(keymap::UNKNOWN_KEY)?;
            if self.click.takes(named, *down) {
                return Ok(Delivered { count: 1, of: 1 });
            }
            // A release goes out wherever the window is now.
            let target = if *down {
                to.key_target()?
            } else {
                to.owner.target()?
            };
            let keys = self.keys.as_mut().ok_or(NO_KEYS)?;
            return keys.key(target, key, *down, input.tag);
        }
        let address = Address {
            window: &to.window,
            placement: to.placement,
            modifiers: self.click.flags(),
        };
        let pointer = self.pointer.as_mut().ok_or(NO_POINTER)?;
        let sent = pointer.post(&address, input);
        match (&input.event, &sent) {
            (InputEvent::PointerMove(_), Ok(_)) => self.click.is_open = true,
            // Without a modifier the first release ends the click.
            (InputEvent::Button { down: false, .. }, _) if self.click.modifiers.is_empty() => {
                self.click.is_open = false;
            }
            _ => {}
        }
        sent
    }
}

impl<P: PointerOs, K: KeyDesk, H: HidOs> Holds for Inputs<P, K, H> {
    fn release(&mut self, done: mpsc::Sender<()>) {
        if self.release_all() {
            // A receiver that stopped listening has already given up on this stop.
            let _ = done.send(());
        }
    }
}
