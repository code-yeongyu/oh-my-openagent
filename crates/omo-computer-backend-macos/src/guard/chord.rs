//! The user's stop chord, and the one latch every tap writes it to. The latch outlives the taps and
//! their listeners, so a press waits there until the session reads it, whatever is replaced meanwhile.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use omo_computer_safety::protected::Chord;

use super::event::{RawEvent, KEY_DOWN};
use crate::keys::keymap;

/// The chord a Mac stops the agent with when the user configured none.
pub const STOP_CHORD: &str = "ctrl+opt+cmd+escape";

/// macOS reports it as a modifier and sends no key press for it.
const CAPS_LOCK: u16 = 57;

/// One key and the modifiers held with it, in one word: the key code below the modifier flags. A tap
/// never sees half of a new chord and never waits for one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StopKeys(u64);

impl StopKeys {
    /// Every flag and a key no keyboard has.
    const NONE: Self = Self(u64::MAX);
    const CODE_BITS: u32 = 16;
    const CODE: u64 = (1 << Self::CODE_BITS) - 1;

    /// `None` for text the engine's chord parser refuses, a key this keyboard has not, or a key
    /// without a modifier: a bare key would stop on ordinary typing.
    fn parse(text: &str) -> Option<Self> {
        let canonical = Chord::parse(text)?.canonical();
        let (modifiers, key) = canonical.rsplit_once('+')?;
        let key = keymap::key(key).filter(|key| key.code != CAPS_LOCK)?;
        let flags = modifiers.split('+').try_fold(0, |flags, name| {
            keymap::key(name).map(|modifier| flags | modifier.flag)
        })?;
        Some(Self(flags << Self::CODE_BITS | u64::from(key.code)))
    }

    /// Other modifiers held beside the chord do not matter: a stop is never missed for a stray key.
    fn are_down(self, code: i64, flags: u64) -> bool {
        let wanted = self.0 >> Self::CODE_BITS;
        u64::try_from(code).is_ok_and(|code| code == self.0 & Self::CODE)
            && flags & wanted == wanted
    }
}

#[derive(Debug)]
pub struct StopLatch {
    keys: AtomicU64,
    pressed: AtomicBool,
    /// The press latched last. A lease's guard that lets it through leaves it to the listener as well,
    /// and the session may have read it in between.
    latched: AtomicU64,
    /// What the session tags its input with, known from its first lease on; 0 until then.
    engine_tag: AtomicU64,
    /// The listener is armed and macOS gave it no tap, or took it away.
    tapless: AtomicBool,
}

impl Default for StopLatch {
    fn default() -> Self {
        let StopKeys(keys) = StopKeys::parse(STOP_CHORD).unwrap_or(StopKeys::NONE);
        Self {
            keys: AtomicU64::new(keys),
            pressed: AtomicBool::new(false),
            latched: AtomicU64::new(0),
            engine_tag: AtomicU64::new(0),
            tapless: AtomicBool::new(false),
        }
    }
}

impl StopLatch {
    /// Listens for `chord` from now on; `false`, and nothing changes, when no key press can be it.
    pub fn set_chord(&self, chord: &str) -> bool {
        let keys = StopKeys::parse(chord);
        if let Some(StopKeys(keys)) = keys {
            self.keys.store(keys, Ordering::SeqCst);
        }
        keys.is_some()
    }

    /// Whether `raw` is the user pressing the chord. A repeat is not: it would stop the agent again
    /// after the user resumed it. What the engine sent, by its tag or by its
    /// process, is not either.
    pub fn is_chord(&self, raw: &RawEvent) -> bool {
        let keys = StopKeys(self.keys.load(Ordering::SeqCst));
        raw.kind == KEY_DOWN
            && !raw.repeats
            && !raw.is_own
            && !self.is_tagged(raw.user_data)
            && keys.are_down(raw.keycode, raw.flags)
    }

    fn is_tagged(&self, user_data: i64) -> bool {
        user_data != 0 && user_data.cast_unsigned() == self.engine_tag.load(Ordering::SeqCst)
    }

    pub fn set_engine_tag(&self, tag: Option<u64>) {
        self.engine_tag.store(tag.unwrap_or(0), Ordering::SeqCst);
    }

    /// Latches the press posted `at`, once however many taps saw it.
    pub fn press(&self, at: u64) {
        if at == 0 || self.latched.swap(at, Ordering::SeqCst) != at {
            self.pressed.store(true, Ordering::SeqCst);
        }
    }

    /// Whether a press waits to be read. It stays for the session.
    pub fn is_pressed(&self) -> bool {
        self.pressed.load(Ordering::SeqCst)
    }

    pub fn take(&self) -> bool {
        self.pressed.swap(false, Ordering::SeqCst)
    }

    pub fn set_tapless(&self, is_tapless: bool) {
        self.tapless.store(is_tapless, Ordering::SeqCst);
    }

    pub fn is_tapless(&self) -> bool {
        self.tapless.load(Ordering::SeqCst)
    }
}
