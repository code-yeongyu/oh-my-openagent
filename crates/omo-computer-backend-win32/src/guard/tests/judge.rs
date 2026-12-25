//! Which events reach the apps, over raw hook fields.

use std::sync::Arc;
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal};

use crate::guard::event::{Held, RawEvent};
use crate::guard::judge::{Fate, Judge, Report, RESTORE_WITHIN};
use Fate::{Pass, Withhold};

const TAG: u64 = 0x9E37_79B9_7F4A_7C15;
const USER: u64 = 0;
/// The half of a tag that reaches a mouse hook.
const LOW: u64 = 0xFFFF_FFFF;
const ESCAPE: u32 = 0x1B;
const SHIFT: u32 = 0xA0;
const KEY: u32 = 0x50;
const LBUTTONDOWN: u32 = 0x201;
const LBUTTONUP: u32 = 0x202;
const BOTH: [bool; 2] = [false, true];

struct Rig {
    judge: Judge,
    report: Arc<Report>,
    now: Instant,
}

impl Rig {
    fn new(hold: bool) -> Self {
        Self::tagged(TAG, hold)
    }

    fn tagged(engine: u64, hold: bool) -> Self {
        let report = Arc::new(Report::default());
        let policy = GuardPolicy {
            engine_tag: Some(engine),
            hold,
        };
        Self {
            judge: Judge::new(policy, Arc::clone(&report)),
            report,
            now: Instant::now(),
        }
    }

    fn sees(&mut self, raw: RawEvent) -> Fate {
        self.judge.on_event(raw, self.now)
    }

    fn signals(&self) -> [Option<GuardSignal>; 2] {
        [self.report.take(), self.report.take()]
    }
}

const fn down(code: u32, tag: u64) -> RawEvent {
    RawEvent::Key {
        code,
        up: false,
        tag,
    }
}

const fn up(code: u32, tag: u64) -> RawEvent {
    RawEvent::Key {
        code,
        up: true,
        tag,
    }
}

/// As Windows delivers it to a hook: with the low half of the `tag` it was sent with.
const fn mouse(message: u32, data: u32, tag: u64) -> RawEvent {
    RawEvent::Mouse {
        message,
        data,
        tag: tag & LOW,
    }
}

const fn moved(tag: u64) -> RawEvent {
    mouse(0x200, 0, tag)
}

#[test]
fn any_press_scroll_or_move_by_the_user_is_withheld_and_ends_a_yielding_lease() {
    let events = [
        down(KEY, USER),
        // Another process's tag is not the engine's.
        down(KEY, TAG ^ 1),
        moved(USER),
        mouse(0x201, 0, USER),
        mouse(0x204, 0, USER),
        mouse(0x207, 0, USER),
        mouse(0x20B, 1 << 16, USER),
        mouse(0x20A, 120 << 16, USER),
        mouse(0x20E, 120 << 16, USER),
    ];
    for event in events {
        let mut rig = Rig::new(false);
        assert_eq!(rig.sees(event), Withhold, "{event:?}");
        assert_eq!(rig.signals(), [Some(GuardSignal::Human), None], "{event:?}");
        let mut held = Rig::new(true);
        assert_eq!(held.sees(event), Withhold, "{event:?}");
        assert_eq!(held.signals(), [None, None], "hold: {event:?}");
    }
}

#[test]
fn the_engines_own_input_passes_and_ends_nothing() {
    for hold in BOTH {
        let mut rig = Rig::new(hold);
        for event in [
            down(ESCAPE, TAG),
            up(ESCAPE, TAG),
            moved(TAG),
            mouse(0x201, 0, TAG),
            mouse(0x202, 0, TAG),
            mouse(0x20A, 120 << 16, TAG),
        ] {
            assert_eq!(rig.sees(event), Pass, "{event:?}");
        }
        assert_eq!(rig.signals(), [None, None]);
    }
}

#[test]
fn a_mouse_event_is_the_engines_by_the_low_half_of_its_tag_however_it_was_widened() {
    // The top bit of the low half is clear in the one and set in the other.
    for engine in [TAG, TAG.rotate_left(32)] {
        let low = engine & LOW;
        let event = |tag| RawEvent::Mouse {
            message: LBUTTONDOWN,
            data: 0,
            tag,
        };
        for own in [low, low | !LOW, engine] {
            let mut rig = Rig::tagged(engine, false);
            assert_eq!(rig.sees(event(own)), Pass, "{own:#x} of {engine:#x}");
            assert_eq!(rig.signals(), [None, None], "{own:#x} of {engine:#x}");
        }
        for foreign in [low ^ 1, low ^ (1 << 31), engine ^ 1, !LOW, USER] {
            let mut rig = Rig::tagged(engine, false);
            assert_eq!(rig.sees(event(foreign)), Withhold, "{foreign:#x}");
            assert_eq!(rig.signals(), [Some(GuardSignal::Human), None]);
        }
    }
    // The engine's own click, with the low half a mouse hook receives, passes and leaves the lease
    // guarding: no signal is raised, its release and a second click pass, and a user click ends it.
    let mut rig = Rig::tagged(TAG, false);
    let click = |tag| RawEvent::Mouse {
        message: LBUTTONDOWN,
        data: 0,
        tag,
    };
    let release = RawEvent::Mouse {
        message: LBUTTONUP,
        data: 0,
        tag: TAG & LOW,
    };
    assert_eq!(rig.sees(click(TAG & LOW)), Pass, "the engine's own click");
    assert_eq!(rig.signals(), [None, None], "the lease survives");
    assert_eq!(rig.sees(release), Pass, "its release");
    assert_eq!(rig.sees(click(TAG & LOW)), Pass, "a second click");
    assert_eq!(rig.signals(), [None, None]);
    assert_eq!(rig.sees(click(USER)), Withhold, "a user click");
    assert_eq!(rig.signals(), [Some(GuardSignal::Human), None]);
    for foreign in [USER, (TAG & LOW) ^ 1] {
        let mut rig = Rig::tagged(TAG, false);
        assert_eq!(rig.sees(click(foreign)), Withhold, "{foreign:#x}");
        assert_eq!(rig.signals(), [Some(GuardSignal::Human), None]);
    }
}

#[test]
fn a_key_is_the_engines_only_by_its_whole_tag() {
    for foreign in [TAG & LOW, TAG ^ (1 << 32)] {
        let mut rig = Rig::new(false);
        assert_eq!(rig.sees(down(KEY, foreign)), Withhold, "{foreign:#x}");
        assert_eq!(rig.signals(), [Some(GuardSignal::Human), None]);
    }
}

#[test]
fn hardware_mouse_input_is_never_the_engines() {
    let mut rig = Rig::tagged(TAG & !LOW, false);
    assert_eq!(rig.sees(moved(USER)), Withhold);
    assert_eq!(rig.signals(), [Some(GuardSignal::Human), None]);
}

#[test]
fn an_escape_gives_the_desktop_back_before_the_session_asks() {
    for hold in BOTH {
        let mut rig = Rig::new(hold);
        assert_eq!(rig.sees(down(ESCAPE, USER)), Withhold);
        assert_eq!(
            rig.sees(up(ESCAPE, USER)),
            Withhold,
            "its press was not seen"
        );
        for event in [
            down(KEY, USER),
            up(KEY, USER),
            moved(USER),
            down(ESCAPE, USER),
        ] {
            assert_eq!(rig.sees(event), Pass, "{event:?}");
        }
        assert_eq!(rig.signals(), [Some(GuardSignal::Escape), None]);
    }
}

#[test]
fn an_escape_after_a_key_is_answered_first() {
    let mut rig = Rig::new(false);
    assert_eq!(rig.sees(down(KEY, USER)), Withhold);
    assert_eq!(rig.sees(down(ESCAPE, USER)), Withhold);
    let both = [Some(GuardSignal::Escape), Some(GuardSignal::Human)];
    assert_eq!(rig.signals(), both);
    assert_eq!(rig.sees(moved(USER)), Pass);
}

#[test]
fn a_yielded_lease_withholds_until_the_restore_is_overdue() {
    let mut rig = Rig::new(false);
    let start = rig.now;
    assert_eq!(rig.sees(down(KEY, USER)), Withhold);
    rig.now = start + RESTORE_WITHIN - Duration::from_millis(1);
    assert_eq!(rig.sees(down(SHIFT, USER)), Withhold);
    rig.now = start + RESTORE_WITHIN;
    assert_eq!(rig.sees(moved(USER)), Pass);
    assert_eq!(rig.sees(down(KEY, USER)), Pass);
    assert_eq!(rig.sees(up(KEY, USER)), Pass, "its last press was seen");
}

#[test]
fn after_the_end_the_engine_can_let_go_and_go_back_but_not_act() {
    for last in [ESCAPE, KEY] {
        let mut rig = Rig::new(false);
        assert_eq!(rig.sees(down(SHIFT, TAG)), Pass);
        assert_eq!(rig.sees(down(last, USER)), Withhold);
        for event in [
            down(KEY, TAG),
            up(KEY, TAG),
            mouse(0x201, 0, TAG),
            mouse(0x202, 0, TAG),
            mouse(0x20A, 120 << 16, TAG),
        ] {
            assert_eq!(rig.sees(event), Withhold, "{event:?}");
        }
        assert_eq!(rig.sees(up(SHIFT, TAG)), Pass, "the app saw it go down");
        assert_eq!(rig.sees(moved(TAG)), Pass, "the restore moves the pointer");
    }
}

#[test]
fn a_release_follows_its_press() {
    let pairs = [
        (down(KEY, USER), up(KEY, USER)),
        (mouse(0x201, 0, USER), mouse(0x202, 0, USER)),
        (mouse(0x204, 0, USER), mouse(0x205, 0, USER)),
        (mouse(0x207, 0, USER), mouse(0x208, 0, USER)),
        (mouse(0x20B, 2 << 16, USER), mouse(0x20C, 2 << 16, USER)),
    ];
    for (press, release) in pairs {
        let mut rig = Rig::new(true);
        assert_eq!(
            rig.sees(release),
            Pass,
            "pressed before the lease: {release:?}"
        );
        assert_eq!(rig.sees(press), Withhold, "{press:?}");
        assert_eq!(rig.sees(release), Withhold, "{release:?}");
        assert_eq!(rig.sees(release), Pass, "only once: {release:?}");
        assert_eq!(rig.signals(), [None, None], "a release ends nothing");
    }
}

#[test]
fn a_key_held_since_before_the_lease_comes_up_even_after_repeating() {
    let mut rig = Rig::new(true);
    rig.judge.hold([Held::Key(KEY)]);
    assert_eq!(rig.sees(down(KEY, USER)), Withhold, "a repeat");
    assert_eq!(rig.sees(up(KEY, USER)), Pass);
    assert_eq!(rig.sees(down(KEY, USER)), Withhold, "a new press");
    assert_eq!(rig.sees(up(KEY, USER)), Withhold);
}

#[test]
fn the_users_release_is_not_the_engines() {
    let mut rig = Rig::new(true);
    assert_eq!(rig.sees(down(SHIFT, TAG)), Pass);
    assert_eq!(rig.sees(down(SHIFT, USER)), Withhold);
    assert_eq!(rig.sees(up(SHIFT, TAG)), Pass);
    assert_eq!(rig.sees(up(SHIFT, USER)), Withhold);
}

#[test]
fn a_closed_guard_withholds_nothing() {
    for hold in BOTH {
        let mut rig = Rig::new(hold);
        assert_eq!(rig.sees(down(KEY, USER)), Withhold);
        rig.report.close();
        for event in [
            up(KEY, USER),
            down(KEY, USER),
            down(KEY, TAG),
            down(ESCAPE, USER),
        ] {
            assert_eq!(rig.sees(event), Pass, "{event:?}");
        }
    }
}
