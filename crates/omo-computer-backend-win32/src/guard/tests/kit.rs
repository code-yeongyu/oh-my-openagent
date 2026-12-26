//! The hooks' thread, its hooks and the time, played by the test.

use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::GuardPolicy;

use crate::guard::event::RawEvent;
use crate::guard::judge::{Fate, Judge};
use crate::guard::seam::{HookServer, Hooks};
use crate::guard::Win32InputGuard;

pub const PATIENCE: Duration = Duration::from_secs(10);
/// Longer than any test runs.
pub const NEVER: Duration = Duration::from_secs(3600);
pub const KEY: RawEvent = RawEvent::Key {
    code: 0x50,
    up: false,
    tag: 0,
};
pub const ESCAPE: RawEvent = RawEvent::Key {
    code: 0x1B,
    up: false,
    tag: 0,
};

pub const KEY_UP: RawEvent = RawEvent::Key {
    code: 0x50,
    up: true,
    tag: 0,
};
pub const ESCAPE_UP: RawEvent = RawEvent::Key {
    code: 0x1B,
    up: true,
    tag: 0,
};
pub const OTHER: RawEvent = RawEvent::Key {
    code: 0x51,
    up: false,
    tag: 0,
};

pub const fn engine_key(tag: u64) -> RawEvent {
    RawEvent::Key {
        code: 0x52,
        up: false,
        tag,
    }
}

pub const fn user_mouse(message: u32) -> RawEvent {
    RawEvent::Mouse {
        message,
        data: 0,
        tag: 0,
    }
}

/// A time that passes only when the test says so.
#[derive(Clone)]
pub struct Clock(Arc<Mutex<Instant>>);

impl Default for Clock {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(Instant::now())))
    }
}

impl Clock {
    pub fn now(&self) -> Instant {
        *self.0.lock().expect("the time")
    }

    pub fn pass(&self, time: Duration) {
        *self.0.lock().expect("the time") += time;
    }
}

/// The hooks' thread of one lease, played by the test. It beats only when the test says so: the
/// watcher acts on a beat whenever it gets to it, so one of the fake's own would end a drain at any step.
pub struct HookThread {
    pub judge: Judge,
    /// `None` once the thread ended.
    pub beats: Option<Sender<Instant>>,
    pub removed: Receiver<()>,
    pub clock: Clock,
}

impl HookThread {
    pub fn sees(&mut self, event: RawEvent) -> Fate {
        self.judge.on_event(event, self.clock.now())
    }

    pub fn withholds(&mut self, event: RawEvent) -> bool {
        self.sees(event) == Fate::Withhold
    }

    /// The thread runs without an event to judge.
    pub fn beats(&mut self) {
        let now = self.clock.now();
        self.judge.wakes(now);
        let beats = self.beats.as_ref().expect("a running thread");
        // Nobody listens once the hooks are out.
        let _ = beats.send(now);
    }

    pub fn wait_for_removal(&self) {
        self.removed
            .recv_timeout(PATIENCE)
            .expect("the hooks are taken out");
    }
}

pub struct FakeHooks(Mutex<Sender<()>>);

impl Hooks for FakeHooks {
    fn remove(&self) {
        // The test may have dropped its end.
        let _ = self.0.lock().expect("removed").send(());
    }
}

pub struct FakeServer {
    pub threads: Sender<HookThread>,
    pub refuses: bool,
    pub lost_after: Option<Duration>,
    pub clock: Clock,
}

impl HookServer for FakeServer {
    type Hooks = FakeHooks;

    fn lost_after(&self) -> Option<Duration> {
        self.lost_after
    }

    fn now(&self) -> Instant {
        self.clock.now()
    }

    fn install(&mut self, judge: Judge, beats: Sender<Instant>) -> Option<FakeHooks> {
        if self.refuses {
            return None;
        }
        let (tell, removed) = channel();
        let thread = HookThread {
            judge,
            beats: Some(beats),
            removed,
            clock: self.clock.clone(),
        };
        self.threads.send(thread).expect("the test listens");
        Some(FakeHooks(Mutex::new(tell)))
    }
}

pub fn guard(lost_after: Duration) -> (Win32InputGuard<FakeServer>, Receiver<HookThread>) {
    let (threads, started) = channel();
    let server = FakeServer {
        threads,
        refuses: false,
        lost_after: Some(lost_after),
        clock: Clock::default(),
    };
    (Win32InputGuard::new(server), started)
}

pub const HOLD: GuardPolicy = GuardPolicy {
    engine_tag: Some(7),
    hold: true,
};
