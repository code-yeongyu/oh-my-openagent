//! Arming, polling, losing and disarming, over hooks the test drives.

use std::sync::mpsc::{channel, Receiver, Sender, TryRecvError};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_core::error::Reason;

use crate::guard::beat::wait_for_loss;
use crate::guard::event::RawEvent;
use crate::guard::judge::{Fate, Judge};
use crate::guard::seam::{HookServer, Hooks};
use crate::guard::Win32InputGuard;

const PATIENCE: Duration = Duration::from_secs(10);
/// Longer than any test runs.
const NEVER: Duration = Duration::from_secs(3600);
const KEY: RawEvent = RawEvent::Key {
    code: 0x50,
    up: false,
    tag: 0,
};
const ESCAPE: RawEvent = RawEvent::Key {
    code: 0x1B,
    up: false,
    tag: 0,
};

/// The hooks' thread of one lease, played by the test.
struct HookThread {
    judge: Judge,
    /// `None` once the thread ended.
    beats: Option<Sender<Instant>>,
    removed: Receiver<()>,
}

impl HookThread {
    fn sees(&mut self, event: RawEvent) -> Fate {
        self.judge.on_event(event, Instant::now())
    }

    fn wait_for_removal(&self) {
        self.removed
            .recv_timeout(PATIENCE)
            .expect("the hooks are taken out");
    }
}

struct FakeHooks(Mutex<Sender<()>>);

impl Hooks for FakeHooks {
    fn remove(&self) {
        // The test may have dropped its end.
        let _ = self.0.lock().expect("removed").send(());
    }
}

struct FakeServer {
    threads: Sender<HookThread>,
    refuses: bool,
    lost_after: Option<Duration>,
}

impl HookServer for FakeServer {
    type Hooks = FakeHooks;

    fn lost_after(&self) -> Option<Duration> {
        self.lost_after
    }

    fn install(&mut self, judge: Judge, beats: Sender<Instant>) -> Option<FakeHooks> {
        if self.refuses {
            return None;
        }
        beats.send(Instant::now()).expect("the first beat");
        let (tell, removed) = channel();
        let thread = HookThread {
            judge,
            beats: Some(beats),
            removed,
        };
        self.threads.send(thread).expect("the test listens");
        Some(FakeHooks(Mutex::new(tell)))
    }
}

fn guard(lost_after: Duration) -> (Win32InputGuard<FakeServer>, Receiver<HookThread>) {
    let (threads, started) = channel();
    let server = FakeServer {
        threads,
        refuses: false,
        lost_after: Some(lost_after),
    };
    (Win32InputGuard::new(server), started)
}

const HOLD: GuardPolicy = GuardPolicy {
    engine_tag: Some(7),
    hold: true,
};

#[test]
fn a_lease_without_hooks_is_refused() {
    for (refuses, lost_after) in [(true, Some(NEVER)), (false, None)] {
        let (threads, started) = channel();
        let mut guard = Win32InputGuard::new(FakeServer {
            threads,
            refuses,
            lost_after,
        });
        let refused = guard.arm(HOLD).expect_err("no hooks");
        assert_eq!(refused.reason, Some(Reason::NoListener));
        assert!(guard.poll().is_err(), "nothing guards");
        assert!(started.try_recv().is_err(), "nothing was installed");
    }
}

#[test]
fn a_new_lease_starts_with_no_signal_and_hooks_of_its_own() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut first = started.recv().expect("hooks");
    assert_eq!(first.sees(ESCAPE), Fate::Withhold);
    guard.arm(HOLD).expect("arms again");
    let mut second = started.recv().expect("hooks");
    assert_eq!(guard.poll(), Ok(None));
    first.wait_for_removal();
    assert_eq!(first.sees(KEY), Fate::Pass);
    assert_eq!(second.sees(KEY), Fate::Withhold);
}

#[test]
fn disarming_or_dropping_the_guard_gives_the_input_back() {
    let ends: [fn(Win32InputGuard<FakeServer>); 2] = [|mut guard| guard.disarm(), drop];
    for end in ends {
        let (mut guard, started) = guard(NEVER);
        guard.arm(HOLD).expect("arms");
        let mut thread = started.recv().expect("hooks");
        assert_eq!(thread.sees(KEY), Fate::Withhold);
        end(guard);
        thread
            .removed
            .try_recv()
            .expect("taken out before it returns");
        assert_eq!(thread.sees(KEY), Fate::Pass);
    }
}

#[test]
fn a_lost_beat_gives_the_input_back_with_no_poll_and_ends_the_lease() {
    type Lose = fn(&mut HookThread);
    let losses: [(&str, Duration, Lose); 3] = [
        ("stopped answering", Duration::from_millis(1), |_| {}),
        ("was away too long", NEVER, |thread| {
            let beats = thread.beats.as_ref().expect("beats");
            beats
                .send(Instant::now() + NEVER * 2)
                .expect("still watched");
        }),
        ("ended", NEVER, |thread| thread.beats = None),
    ];
    for (loss, lost_after, lose) in losses {
        let (mut guard, started) = guard(lost_after);
        guard.arm(HOLD).expect("arms");
        let mut thread = started.recv().expect("hooks");
        lose(&mut thread);
        thread.wait_for_removal();
        assert_eq!(thread.sees(KEY), Fate::Pass, "the thread {loss}");
        let lost = guard.poll().expect_err(loss);
        assert_eq!(lost.reason, Some(Reason::Deaf), "the thread {loss}");
        assert!(guard.poll().is_err(), "it stays lost: the thread {loss}");
    }
}

#[test]
fn an_escape_seen_before_the_loss_is_still_answered() {
    let (mut guard, started) = guard(NEVER);
    guard.arm(HOLD).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(thread.sees(ESCAPE), Fate::Withhold);
    thread.beats = None;
    thread.wait_for_removal();
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Escape)));
    assert!(guard.poll().is_err());
}

#[test]
fn only_the_distance_between_two_beats_counts() {
    let start = Instant::now();
    let (beat, beats) = channel();
    for step in 0..20 {
        beat.send(start + NEVER * step).expect("open");
    }
    drop(beat);
    wait_for_loss(&beats, NEVER);
    assert_eq!(
        beats.try_recv(),
        Err(TryRecvError::Disconnected),
        "all read"
    );
}
