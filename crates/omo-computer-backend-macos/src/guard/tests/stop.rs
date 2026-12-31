//! The stop chord as the listening tap and the guard hear it, and every way the listener goes deaf.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use omo_computer_core::backend::input_guard::{GuardSignal, InputGuard};
use omo_computer_core::backend::{BackendClock, BackendResult, StopListener};
use omo_computer_core::capabilities::DeafReason;

use super::kit::{
    by_engine, chord_k, escape_with, key, policy, Desk, CHORD_FLAGS, ESCAPE, KEY_DOWN, KEY_UP,
    SHIFT_DOWN,
};
use crate::guard::event::RawEvent;
use crate::guard::{MacInputGuard, MacStopListener, StopPath, DEAF};

const K: i64 = 40;
const CONTROL_OPTION: u64 = 0xC_0000;
const DISABLED: u32 = 0xFFFF_FFFE;

#[derive(Default)]
struct Time(AtomicU64);

impl BackendClock for Time {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }

    fn wait_ms(&self, ms: u64) {
        self.0.fetch_add(ms, Ordering::SeqCst);
    }
}

struct Armed {
    desk: Desk,
    time: Arc<Time>,
    guard: MacInputGuard<Desk>,
    path: StopPath<Desk>,
    listener: MacStopListener<Desk>,
}

impl Armed {
    fn on(desk: Desk) -> Self {
        let time = Arc::<Time>::default();
        let guard = desk.guard();
        let path = guard.stop_path();
        let listener = path.listen(Arc::clone(&time) as _);
        Self {
            desk,
            time,
            guard,
            path,
            listener,
        }
    }

    fn poll(&mut self) -> BackendResult<bool> {
        self.listener.poll_stop()
    }
}

#[test]
fn only_the_users_press_of_the_whole_chord_stops_and_every_key_reaches_its_app() {
    let chord = escape_with(CHORD_FLAGS);
    for (what, raw, stops) in [
        ("the chord", chord, true),
        (
            "with a stray Shift",
            escape_with(CHORD_FLAGS | SHIFT_DOWN),
            true,
        ),
        (
            "from another program",
            RawEvent {
                user_data: 1,
                ..chord
            },
            true,
        ),
        (
            "from the engine",
            RawEvent {
                is_own: true,
                ..by_engine(chord)
            },
            false,
        ),
        (
            "its repeat",
            RawEvent {
                repeats: true,
                ..chord
            },
            false,
        ),
        (
            "its release",
            RawEvent {
                kind: KEY_UP,
                ..chord
            },
            false,
        ),
        ("without Command", escape_with(CONTROL_OPTION), false),
        (
            "another key",
            RawEvent {
                keycode: K,
                ..chord
            },
            false,
        ),
    ] {
        let mut armed = Armed::on(Desk::new());
        assert!(armed.desk.send(0, raw), "{what} was kept from the user");
        assert_eq!(armed.poll(), Ok(stops), "{what}");
        assert_eq!(armed.poll(), Ok(false), "{what} counts once");
    }
}

#[test]
fn the_configured_chord_replaces_the_default_and_one_no_press_can_be_is_refused() {
    let mut armed = Armed::on(Desk::new());
    armed.path.set_chord("alt+ctrl+k").expect("a chord");
    for unheard in ["k", "ctrl+", "ctrl+alt", "ctrl+capslock", "ctrl+nokey", ""] {
        assert_eq!(armed.path.set_chord(unheard), Err(DEAF), "{unheard}");
    }
    assert!(armed.desk.send(0, escape_with(CHORD_FLAGS)));
    assert_eq!(armed.poll(), Ok(false), "no longer the chord");
    assert!(armed.desk.send(1, chord_k()));
    assert_eq!(armed.poll(), Ok(true));
}

#[test]
fn a_call_beside_no_lease_is_over_from_the_chord_until_the_session_read_it() {
    let mut armed = Armed::on(Desk::new());
    let view = armed.guard.view();
    assert!(!view.is_call_over());
    assert!(armed.desk.send(0, escape_with(CHORD_FLAGS)));
    assert!(view.is_call_over());
    assert_eq!(armed.poll(), Ok(true));
    assert!(!view.is_call_over(), "the session has it now");
}

#[test]
fn a_chord_the_guard_withholds_ends_the_lease_and_is_heard_all_the_same() {
    for hold in [false, true] {
        let mut armed = Armed::on(Desk::new());
        armed.path.set_chord("ctrl+alt+k").expect("a chord");
        armed.guard.arm(policy(hold)).expect("armed");
        assert!(armed.desk.send(0, by_engine(chord_k())), "the engine's own");
        assert_eq!(armed.poll(), Ok(false));
        assert!(!armed.desk.send(1, chord_k()), "withheld");
        assert_eq!(armed.guard.poll(), Ok(Some(GuardSignal::Escape)), "{hold}");
        assert_eq!(armed.poll(), Ok(true), "{hold}");
    }
}

#[test]
fn a_chord_withheld_by_a_lease_reaches_the_listener_again_during_the_drain() {
    let mut armed = Armed::on(Desk::new());
    armed.path.set_chord("ctrl+alt+k").expect("a chord");
    armed.guard.arm(policy(false)).expect("armed");
    assert!(
        !armed.desk.send(1, chord_k()),
        "the guard withholds the chord"
    );
    assert_eq!(armed.poll(), Ok(true), "the first press latches");
    assert_eq!(armed.guard.disarm(), Some(GuardSignal::Escape));
    assert!(
        !armed.desk.send(2, key(KEY_UP, K)),
        "the drain withholds the release"
    );
    assert!(
        armed.desk.send(3, chord_k()),
        "a new press passes the drained guard"
    );
    assert_eq!(
        armed.poll(),
        Ok(true),
        "the listener behind it latches the chord"
    );
}

#[test]
fn a_press_nobody_read_outlives_its_listener_its_tap_and_a_new_chord() {
    let mut armed = Armed::on(Desk::new());
    assert!(armed.desk.send(0, escape_with(CHORD_FLAGS)));
    armed.path.set_chord("ctrl+alt+k").expect("a chord");
    armed.listener = armed.path.listen(Arc::clone(&armed.time) as _);
    assert_eq!(armed.desk.taps(), 1, "the replaced listener's tap is gone");
    let _ = armed.desk.send(1, key(DISABLED, 0));
    assert_eq!(armed.poll(), Ok(true));
    assert_eq!(armed.poll(), Err(DEAF));
}

#[test]
fn a_lost_tap_is_told_before_another_is_tried_on_the_ladder() {
    let stall = |desk: &Desk| desk.stalled.store(true, Ordering::SeqCst);
    let losses: [fn(&Desk); 2] = [stall, |desk| {
        let _ = desk.send(0, key(DISABLED, 0));
    }];
    for lose in losses {
        let mut armed = Armed::on(Desk::new());
        assert_eq!(armed.poll(), Ok(false));
        lose(&armed.desk);
        armed.time.wait_ms(60_000);
        assert_eq!(armed.poll(), Err(DEAF), "told, however late");
        assert_eq!(armed.desk.taps(), 0);
        assert_eq!(
            armed.path.deaf_reason(),
            Some(DeafReason::HookInstallFailed)
        );
        armed.desk.stalled.store(false, Ordering::SeqCst);
        armed.time.wait_ms(249);
        assert_eq!(armed.poll(), Err(DEAF));
        armed.time.wait_ms(1);
        assert_eq!(armed.poll(), Ok(false));
        assert_eq!(armed.path.deaf_reason(), None);
        assert!(armed.desk.send(0, escape_with(CHORD_FLAGS)));
        assert_eq!(armed.poll(), Ok(true));
    }
}

#[test]
fn a_tap_macos_keeps_refusing_parks_until_the_stop_path_starts_again() {
    let desk = Desk::new();
    desk.refuses.store(true, Ordering::SeqCst);
    let mut armed = Armed::on(desk);
    for wait in [250, 500, 1_000, 2_000, 4_000] {
        armed.time.wait_ms(wait);
        assert_eq!(armed.poll(), Err(DEAF));
    }
    armed.desk.refuses.store(false, Ordering::SeqCst);
    armed.time.wait_ms(60_000);
    assert_eq!(armed.poll(), Err(DEAF), "parked");
    armed.listener = armed.path.listen(Arc::clone(&armed.time) as _);
    assert_eq!(armed.poll(), Ok(false));
}

#[test]
fn secure_input_is_deaf_only_while_it_lasts_and_keeps_an_earlier_press() {
    let mut armed = Armed::on(Desk::new());
    assert!(armed.desk.send(0, escape_with(CHORD_FLAGS)));
    armed.desk.secure.store(true, Ordering::SeqCst);
    assert_eq!(armed.poll(), Ok(true));
    assert_eq!(armed.poll(), Err(DEAF));
    assert_eq!(
        armed.path.deaf_reason(),
        Some(DeafReason::SecureInputActive)
    );
    armed.desk.secure.store(false, Ordering::SeqCst);
    assert_eq!(armed.poll(), Ok(false));
}

#[test]
fn a_missing_grant_is_deaf_asks_for_nothing_and_ends_with_the_grant() {
    let desk = Desk::new();
    desk.untrusted.store(true, Ordering::SeqCst);
    let mut armed = Armed::on(desk);
    for _ in 0..8 {
        armed.time.wait_ms(10_000);
        assert_eq!(armed.poll(), Err(DEAF));
    }
    assert_eq!(
        armed.path.deaf_reason(),
        Some(DeafReason::HookInstallFailed)
    );
    armed.desk.untrusted.store(false, Ordering::SeqCst);
    assert_eq!(armed.poll(), Ok(false));
    armed.desk.untrusted.store(true, Ordering::SeqCst);
    assert_eq!(armed.poll(), Err(DEAF), "the grant was taken back");
    assert_eq!(armed.desk.taps(), 0);
}

#[test]
fn the_tap_ends_with_its_listener_and_no_press_is_left_for_plain_escape() {
    let mut armed = Armed::on(Desk::new());
    assert!(armed.desk.send(0, key(KEY_DOWN, ESCAPE)));
    assert_eq!(armed.poll(), Ok(false));
    let desk = armed.desk.clone();
    drop(armed);
    assert_eq!(desk.taps(), 0);
}

/// A guard whose lease is over lets the user's keys through, so both taps see the same press.
#[test]
fn one_press_seen_by_the_guard_and_the_listener_stops_once() {
    let mut armed = Armed::on(Desk::new());
    armed.guard.arm(policy(false)).expect("armed");
    assert!(!armed.desk.send(0, key(KEY_DOWN, K)), "ends the lease");
    let press = |at| RawEvent {
        at,
        ..escape_with(CHORD_FLAGS)
    };
    assert!(armed.desk.show(0, 600, press(77)), "let through");
    assert_eq!(armed.poll(), Ok(true));
    assert!(armed.desk.show(1, 600, press(77)));
    assert_eq!(armed.poll(), Ok(false), "the same press");
    assert!(armed.desk.show(1, 900, press(78)));
    assert_eq!(armed.poll(), Ok(true), "the user pressed again");
}
