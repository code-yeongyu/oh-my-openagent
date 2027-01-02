//! A fake window server: the installed tap judges every input, and what passes reaches an app that
//! remembers which keys it believes are down.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::{GuardPolicy, InputGuard};

use crate::guard::duty::Duty;
use crate::guard::event::RawEvent;
use crate::guard::seam::{Tap, TapServer};
use crate::guard::watch::Fate;
use crate::guard::MacInputGuard;

pub const TAG: u64 = 0xD00D_FEED_0000_0001;
pub const KEY_DOWN: u32 = 10;
pub const KEY_UP: u32 = 11;
pub const FLAGS_CHANGED: u32 = 12;
pub const A: i64 = 0;
pub const ESCAPE: i64 = 53;
pub const SHIFT: i64 = 56;
pub const SHIFT_DOWN: u64 = 0x2_0002;
pub const LEFT_DOWN: u32 = 1;
pub const OTHER_DOWN: u32 = 25;
/// macOS turned the tap off.
pub const DISABLED: u32 = 0xFFFF_FFFE;

struct Screen {
    /// Front first: a new tap goes in front of the ones there are.
    taps: Vec<(u64, Duty)>,
    installed: u64,
    sent: u64,
    down: BTreeSet<i64>,
    /// The desk's clock: the time of the last event it sent.
    now: Instant,
}

#[derive(Clone)]
pub struct Desk {
    screen: Arc<Mutex<Screen>>,
    start: Instant,
    pub untrusted: Arc<AtomicBool>,
    pub refuses: Arc<AtomicBool>,
    pub secure: Arc<AtomicBool>,
    pub stalled: Arc<AtomicBool>,
}

pub struct FakeTap(Desk, u64);

impl Drop for FakeTap {
    fn drop(&mut self) {
        let mut screen = self.0.screen.lock().expect("screen");
        screen.taps.retain(|(id, _)| *id != self.1);
    }
}

impl Tap for FakeTap {
    fn is_live(&self) -> bool {
        !self.0.stalled.load(Ordering::SeqCst)
    }
}

impl TapServer for Desk {
    type Tap = FakeTap;

    fn is_trusted(&self) -> bool {
        !self.untrusted.load(Ordering::SeqCst)
    }

    fn hides_keys(&self) -> bool {
        self.secure.load(Ordering::SeqCst)
    }

    fn install(&mut self, duty: Duty) -> Option<FakeTap> {
        assert!(self.is_trusted(), "macOS would prompt");
        if self.refuses.load(Ordering::SeqCst) {
            return None;
        }
        let mut screen = self.screen.lock().expect("screen");
        screen.installed += 1;
        let id = screen.installed;
        screen.taps.insert(0, (id, duty));
        Some(FakeTap(self.clone(), id))
    }

    fn now(&self) -> Instant {
        self.screen.lock().expect("screen").now
    }
}

impl Desk {
    pub fn new() -> Self {
        let start = Instant::now();
        Self {
            screen: Arc::new(Mutex::new(Screen {
                taps: Vec::new(),
                installed: 0,
                sent: 0,
                down: BTreeSet::new(),
                now: start,
            })),
            start,
            untrusted: Arc::default(),
            refuses: Arc::default(),
            secure: Arc::default(),
            stalled: Arc::default(),
        }
    }

    pub fn guard(&self) -> MacInputGuard<Self> {
        MacInputGuard::new(self.clone())
    }

    /// A guard armed for the engine's [`TAG`].
    pub fn armed(&self, hold: bool) -> MacInputGuard<Self> {
        let mut guard = self.guard();
        guard.arm(policy(hold)).expect("armed");
        guard
    }

    /// Sends `raw` at `ms` on the desk's clock; whether an app got it.
    pub fn send(&self, ms: u64, raw: RawEvent) -> bool {
        self.send_at(self.start + Duration::from_millis(ms), raw)
    }

    /// For the tests that wait on a real child process.
    #[cfg(unix)]
    pub fn press_now(&self, raw: RawEvent) -> bool {
        self.send_at(Instant::now(), raw)
    }

    fn send_at(&self, now: Instant, raw: RawEvent) -> bool {
        let mut screen = self.screen.lock().expect("screen");
        screen.now = screen.now.max(now);
        screen.sent += 1;
        let raw = RawEvent {
            at: screen.sent,
            ..raw
        };
        // Secure input shows key presses to no tap. A tap behind one that withholds sees nothing.
        let is_hidden = self.secure.load(Ordering::SeqCst) && raw.kind == KEY_DOWN;
        let passes = is_hidden
            || self.stalled.load(Ordering::SeqCst)
            || screen
                .taps
                .iter_mut()
                .all(|(_, duty)| duty.on_event(raw, now) == Fate::Pass);
        if passes {
            let is_down = raw.kind == KEY_DOWN || raw.kind == FLAGS_CHANGED && raw.flags != 0;
            if is_down {
                screen.down.insert(raw.keycode);
            } else {
                screen.down.remove(&raw.keycode);
            }
        }
        // A guard that closed and drained, or a lost tap, leaves nothing to withhold: it goes.
        screen.taps.retain(|(_, duty)| !duty.is_drained(now));
        passes
    }

    /// The moment `ms` on the desk's clock.
    pub fn at(&self, ms: u64) -> Instant {
        self.start + Duration::from_millis(ms)
    }

    /// The clock moves to `ms` with no input, as the run-loop timer of a drained tap would.
    pub fn advance(&self, ms: u64) {
        let now = self.start + Duration::from_millis(ms);
        let mut screen = self.screen.lock().expect("screen");
        screen.now = screen.now.max(now);
        screen.taps.retain(|(_, duty)| !duty.is_drained(now));
    }

    /// Shows `raw` to one tap alone, the front one being 0: each has a thread of its own, and the
    /// session may run between them. Whether that tap lets it pass.
    pub fn show(&self, tap: usize, ms: u64, raw: RawEvent) -> bool {
        let now = self.start + Duration::from_millis(ms);
        let mut screen = self.screen.lock().expect("screen");
        screen.now = screen.now.max(now);
        let passes = screen.taps[tap].1.on_event(raw, now) == Fate::Pass;
        screen.taps.retain(|(_, duty)| !duty.is_drained(now));
        passes
    }

    /// How many taps there are.
    pub fn taps(&self) -> usize {
        self.screen.lock().expect("screen").taps.len()
    }

    /// The keys the apps believe are down.
    pub fn down(&self) -> Vec<i64> {
        let screen = self.screen.lock().expect("screen");
        screen.down.iter().copied().collect()
    }
}

pub const fn policy(hold: bool) -> GuardPolicy {
    GuardPolicy {
        engine_tag: Some(TAG),
        hold,
    }
}

pub fn key(kind: u32, keycode: i64) -> RawEvent {
    RawEvent {
        kind,
        keycode,
        ..RawEvent::default()
    }
}

pub fn press(kind: u32, button: i64) -> RawEvent {
    RawEvent {
        kind,
        button,
        ..RawEvent::default()
    }
}

pub fn repeat(keycode: i64) -> RawEvent {
    RawEvent {
        repeats: true,
        ..key(KEY_DOWN, keycode)
    }
}

pub fn by_engine(raw: RawEvent) -> RawEvent {
    RawEvent {
        user_data: TAG.cast_signed(),
        ..raw
    }
}

/// Escape with `flags` down, as the default stop chord is pressed.
pub fn escape_with(flags: u64) -> RawEvent {
    RawEvent {
        flags,
        ..key(KEY_DOWN, ESCAPE)
    }
}

/// Control, Option and Command.
pub const CHORD_FLAGS: u64 = 0x1C_0000;

/// K with Control and Option down: a chord without Escape in it.
pub fn chord_k() -> RawEvent {
    RawEvent {
        flags: 0xC_0000,
        ..key(KEY_DOWN, 40)
    }
}
