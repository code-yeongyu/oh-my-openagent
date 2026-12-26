//! The drain of keys a lease withheld, its limit, and the takeover by the next lease.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::{GuardSignal, InputGuard};

use super::kit::{key, policy, repeat, Desk, A, KEY_DOWN, KEY_UP};
use crate::guard::chord::StopLatch;
use crate::guard::duty::Duty;
use crate::guard::held::DRAIN_WITHIN;
use crate::guard::report::Report;
use crate::guard::seam::TapServer;
use crate::guard::watch::{Fate, Step, Watch};
use crate::guard::MacInputGuard;

const LIMIT_MS: u64 = 2_000;

#[test]
fn the_drain_limit_is_two_seconds() {
    assert_eq!(DRAIN_WITHIN, Duration::from_millis(LIMIT_MS));
}

#[test]
fn a_withheld_keys_repeat_and_release_stay_withheld_after_disarm() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(
        !desk.send(0, key(KEY_DOWN, A)),
        "the press is withheld and ends the lease"
    );
    assert_eq!(guard.disarm(), Some(GuardSignal::Human));
    assert_eq!(desk.taps(), 1, "the tap drains");
    assert!(!desk.send(100, repeat(A)), "the repeat stays withheld");
    assert!(desk.down().is_empty());
    assert!(
        !desk.send(200, key(KEY_UP, A)),
        "the release stays withheld"
    );
    assert!(desk.down().is_empty());
    assert_eq!(desk.taps(), 0, "the tap goes on the last key-up");
    assert!(
        desk.send(201, key(KEY_DOWN, A)),
        "input is back once the key is up"
    );
}

#[test]
fn a_key_held_past_the_limit_gives_the_input_back() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert_eq!(guard.disarm(), Some(GuardSignal::Human));
    assert!(
        !desk.send(LIMIT_MS - 1, repeat(A)),
        "below the limit the repeat stays withheld"
    );
    assert!(
        desk.send(LIMIT_MS, repeat(A)),
        "past the limit the input is back"
    );
}

#[test]
fn the_drain_tap_goes_at_the_limit_without_a_new_event() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert_eq!(guard.disarm(), Some(GuardSignal::Human));
    assert_eq!(desk.taps(), 1);
    desk.advance(LIMIT_MS - 1);
    assert_eq!(desk.taps(), 1, "below the limit it stays");
    desk.advance(LIMIT_MS);
    assert_eq!(
        desk.taps(),
        0,
        "the run-loop timer takes the tap at the limit"
    );
    assert!(desk.send(LIMIT_MS + 1, repeat(A)), "input is back");
}

#[test]
fn a_new_lease_takes_the_drain_over_without_a_signal() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)), "withheld, ends the lease");
    assert_eq!(guard.disarm(), Some(GuardSignal::Human));
    guard.arm(policy(false)).expect("the new lease");
    assert_eq!(desk.taps(), 1, "one tap guards the new lease");
    assert_eq!(guard.poll().expect("live"), None, "no signal at arm");
    assert!(
        !desk.send(100, repeat(A)),
        "the drain's repeat stays withheld"
    );
    assert_eq!(guard.poll().expect("live"), None, "the repeat is no signal");
    assert!(
        !desk.send(200, key(KEY_UP, A)),
        "the drain's release stays withheld"
    );
    assert_eq!(
        guard.poll().expect("live"),
        None,
        "the release is no signal"
    );
    assert!(
        !desk.send(300, key(KEY_DOWN, A)),
        "a fresh press is judged by the new lease"
    );
    assert_eq!(guard.poll().expect("live"), Some(GuardSignal::Human));
}

#[test]
fn a_first_press_after_a_missed_key_up_ends_the_drain_and_is_judged() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert_eq!(guard.disarm(), Some(GuardSignal::Human));
    guard.arm(policy(false)).expect("the new lease");
    assert!(
        !desk.send(300, key(KEY_DOWN, A)),
        "the first press is judged, not swallowed"
    );
    assert_eq!(guard.poll().expect("live"), Some(GuardSignal::Human));
}

#[test]
fn a_taken_over_drain_gives_input_back_past_its_old_limit() {
    let desk = Desk::new();
    let mut guard = desk.armed(false);
    assert!(!desk.send(0, key(KEY_DOWN, A)));
    assert_eq!(guard.disarm(), Some(GuardSignal::Human));
    guard.arm(policy(false)).expect("the new lease");
    assert!(
        desk.send(LIMIT_MS, repeat(A)),
        "past the old limit the repeat passes"
    );
    assert_eq!(guard.poll().expect("live"), None, "and records no signal");
}

#[test]
fn a_press_recorded_just_before_disarm_is_in_the_drain() {
    let at = Instant::now();
    let report = Arc::new(Report::default());
    let mut watch = Watch::new(
        policy(false),
        Arc::clone(&report),
        Arc::new(StopLatch::default()),
    );
    let closed = Arc::new(Mutex::new(None));
    let hook_report = Arc::clone(&report);
    let hook_closed = Arc::clone(&closed);
    watch.hook = Some(Box::new(move |step, _report| {
        if step == Step::AfterRecord {
            hook_report.held().own().close(at);
            let signal = hook_report.close();
            // What a new lease takes over is decided now, before the judge goes on.
            let is_held = !hook_report.held().is_over(at);
            *hook_closed.lock().expect("closed") = Some((signal, is_held));
        }
    }));
    assert_eq!(watch.on_event(key(KEY_DOWN, A), at), Fate::Withhold);
    assert_eq!(
        *closed.lock().expect("closed"),
        Some((Some(GuardSignal::Human), true)),
        "the record before the swap is the answer, and disarm sees the key after it"
    );
    assert_eq!(
        watch.on_event(repeat(A), at + Duration::from_millis(10)),
        Fate::Withhold,
        "the repeat is in the drain"
    );
}

/// Nothing is recorded under hold: the word alone says whether the lease still runs.
#[test]
fn a_press_the_policy_drops_is_in_the_drain_or_passes_at_the_end_of_its_lease() {
    let at = Instant::now();
    for (moment, fate) in [
        (Step::AfterInsert, Fate::Pass),
        (Step::AfterRecord, Fate::Withhold),
    ] {
        let report = Arc::new(Report::default());
        let mut watch = Watch::new(policy(true), Arc::clone(&report), Arc::default());
        let ends = Arc::clone(&report);
        watch.hook = Some(Box::new(move |step, _| {
            if step == moment {
                ends.held().own().close(at);
                assert_eq!(ends.close(), None);
            }
        }));
        assert_eq!(watch.on_event(key(KEY_DOWN, A), at), fate, "{moment:?}");
        assert_eq!(report.held().is_over(at), fate == Fate::Pass, "{moment:?}");
    }
}

#[test]
fn a_press_whose_record_fails_passes_and_is_not_held() {
    let at = Instant::now();
    let report = Arc::new(Report::default());
    let mut watch = Watch::new(
        policy(false),
        Arc::clone(&report),
        Arc::new(StopLatch::default()),
    );
    let hook_report = Arc::clone(&report);
    watch.hook = Some(Box::new(move |step, _report| {
        if step == Step::AfterInsert {
            let _ = hook_report.close();
        }
    }));
    assert_eq!(
        watch.on_event(key(KEY_DOWN, A), at),
        Fate::Pass,
        "a press whose record found the word closed passes"
    );
    assert!(
        report.held().own().is_empty(),
        "the key this event added is taken out again"
    );
}

#[test]
fn a_repeat_at_the_end_of_the_lease_stays_withheld_and_its_key_held() {
    let at = Instant::now();
    let report = Arc::new(Report::default());
    let mut watch = Watch::new(
        policy(false),
        Arc::clone(&report),
        Arc::new(StopLatch::default()),
    );
    assert_eq!(
        watch.on_event(key(KEY_DOWN, A), at),
        Fate::Withhold,
        "the first press is withheld and recorded"
    );
    let hook_report = Arc::clone(&report);
    watch.hook = Some(Box::new(move |step, _report| {
        if step == Step::AfterInsert {
            hook_report.held().own().close(at);
            let _ = hook_report.close();
        }
    }));
    assert_eq!(
        watch.on_event(repeat(A), at + Duration::from_millis(10)),
        Fate::Withhold,
        "a repeat of a key withheld before stays withheld"
    );
    assert!(
        !report.held().own().is_empty(),
        "the key withheld before stays in the held set"
    );
}

struct Handover {
    desk: Desk,
    during: Arc<AtomicBool>,
    sent: Arc<Mutex<Option<bool>>>,
}

impl TapServer for Handover {
    type Tap = <Desk as TapServer>::Tap;

    fn is_trusted(&self) -> bool {
        self.desk.is_trusted()
    }

    fn hides_keys(&self) -> bool {
        self.desk.hides_keys()
    }

    fn now(&self) -> Instant {
        self.desk.now()
    }

    fn install(&mut self, duty: Duty) -> Option<Self::Tap> {
        if self.during.swap(false, Ordering::SeqCst) {
            let sent = self.desk.send(50, key(KEY_UP, A));
            *self.sent.lock().expect("sent") = Some(sent);
        }
        self.desk.install(duty)
    }
}

#[test]
fn a_key_up_during_the_handover_is_not_missed() {
    let (desk, mut guard) = released_during_the_handover();
    assert!(
        !desk.send(60, key(KEY_DOWN, A)),
        "the first press is judged by the new lease"
    );
    assert_eq!(
        guard.poll().expect("live"),
        Some(GuardSignal::Human),
        "the new lease ends as Human, nothing swallowed"
    );
}

/// Both leases know of the key-up, so nothing is left to withhold and no tap stays for the limit.
#[test]
fn a_key_up_during_the_handover_leaves_no_drain_behind() {
    let (desk, mut guard) = released_during_the_handover();
    assert_eq!(guard.disarm(), None);
    desk.advance(60);
    assert_eq!(desk.taps(), 0);
}

/// The second lease of a guard, armed while the key the first one withheld came up.
fn released_during_the_handover() -> (Desk, MacInputGuard<Handover>) {
    let desk = Desk::new();
    let during = Arc::new(AtomicBool::new(false));
    let sent = Arc::new(Mutex::new(None));
    let mut guard = MacInputGuard::new(Handover {
        desk: desk.clone(),
        during: Arc::clone(&during),
        sent: Arc::clone(&sent),
    });
    guard.arm(policy(false)).expect("first lease");
    assert!(
        !desk.send(0, key(KEY_DOWN, A)),
        "withheld, ends the first lease"
    );
    assert_eq!(guard.disarm(), Some(GuardSignal::Human));
    during.store(true, Ordering::SeqCst);
    guard.arm(policy(false)).expect("the new lease");
    assert_eq!(
        *sent.lock().expect("sent"),
        Some(false),
        "the old drain withheld the release during the handover"
    );
    (desk, guard)
}
