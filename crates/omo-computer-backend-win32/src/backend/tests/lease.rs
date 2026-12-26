//! The lease path of the assembly: whose tag, which windows, what a send is refused for.

use omo_computer_core::backend::foreground::Origin;
use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_core::backend::{
    Backend, BackendResult, Delivered, InputEvent, Route, TaggedInput,
};
use omo_computer_core::error::{ComputerCode, EngineCode, Reason};
use omo_computer_core::params::{Button, Point};

use super::kit::{assembled, assembled_with, ADMIN, EDITOR};
use crate::guard::tests::kit::{engine_key, guard, user_mouse, KEY, KEY_UP, NEVER};

const TAG: u64 = 0x4F4D_4F31;
const POLICY: GuardPolicy = GuardPolicy {
    engine_tag: Some(TAG),
    hold: false,
};

/// The guard is armed before the lease reads or changes anything, and it judges the lease's own
/// first input: that input has to carry the session's tag already.
#[test]
fn the_tag_the_guard_is_armed_with_is_the_leases_before_its_first_entry() {
    let (mut backend, mut guard, script) = assembled(2);
    guard.arm(POLICY).expect("arms");
    let lease = backend.foreground().expect("a lease");
    lease.enter(&EDITOR.id()).expect("enters");
    let tag = format!("tag {TAG}");
    assert_eq!(
        script.take_log(),
        [
            format!("arm Some({TAG})"),
            tag.clone(),
            "enter 100".to_owned()
        ]
    );
    let lease = backend.foreground().expect("a lease");
    lease
        .restore(&Origin::default(), &Origin::default())
        .expect("restores");
    lease.release_held();
    assert_eq!(script.take_log(), [tag.as_str(), "restore", "release"]);
    assert_eq!(guard.poll(), Ok(Some(GuardSignal::Escape)));
    assert_eq!(guard.disarm(), None);
    assert_eq!(script.take_log(), ["disarm"]);
}

/// Only a guard that is in and hears everything can tell that the user did nothing.
#[test]
fn the_lease_hears_every_input_of_the_user_while_its_guard_is_in() {
    let (hooks, started) = guard(NEVER);
    let (_backend, mut guard, script) = assembled_with(2, hooks);
    let user_input = script.lock().user_input.take().expect("listens");
    assert_eq!(user_input.count(), None, "no guard yet");
    guard.arm(POLICY).expect("arms");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(user_input.count(), Some(0));
    let _ = thread.sees(engine_key(TAG));
    let _ = thread.sees(user_mouse(0x200));
    assert_eq!(user_input.count(), Some(0), "the engine, and a move");
    let acts = [
        KEY,
        KEY_UP,
        user_mouse(0x201),
        user_mouse(0x202),
        user_mouse(0x20A),
    ];
    for (before, act) in (0..).zip(acts) {
        assert_eq!(user_input.count(), Some(before));
        let _ = thread.sees(act);
    }
    assert_eq!(user_input.count(), Some(5));
    assert_eq!(guard.disarm(), Some(GuardSignal::Human));
    assert_eq!(user_input.count(), None, "the lease ended");
    guard.arm(POLICY).expect("arms again");
    let mut thread = started.recv().expect("hooks");
    assert_eq!(user_input.count(), Some(0));
    thread.judge.wakes(thread.clock.now() + NEVER * 2);
    assert_eq!(user_input.count(), None, "the guard was lost");
}

#[test]
fn a_window_above_the_engines_reach_is_never_entered() {
    let (mut backend, _guard, script) = assembled(2);
    let lease = backend.foreground().expect("a lease");
    let refused = lease.enter(&ADMIN.id()).err().expect("refused");
    assert_eq!(refused.code, EngineCode::PermissionDenied);
    assert_eq!(
        refused.computer_code(),
        Ok(ComputerCode::PermissionRequired)
    );
    assert_eq!(script.take_log(), [""; 0]);
}

fn post(event: InputEvent, under_pointer_is_admin: bool) -> (BackendResult<Delivered>, usize) {
    let (mut backend, _guard, script) = assembled(2);
    {
        let mut state = script.lock();
        let (pointer, front) = if under_pointer_is_admin {
            (ADMIN, EDITOR)
        } else {
            (EDITOR, ADMIN)
        };
        state.under_pointer = Some(pointer);
        state.front = Some(front);
    }
    let reply = backend.post_input(&TaggedInput { event, tag: TAG }, Route::ForegroundHid);
    (reply, script.take_log().len())
}

/// Windows drops such input without an error, so it has to be refused before it is sent. A
/// release always goes out: refusing one would leave the button or key down.
#[test]
fn a_press_that_would_land_above_the_engines_reach_is_refused_and_a_release_is_not() {
    let button = |down| InputEvent::Button {
        button: Button::Left,
        down,
    };
    let key = |down| InputEvent::Key {
        key: "a".to_owned(),
        down,
    };
    let scroll = InputEvent::Scroll { dx: 0.0, dy: 1.0 };
    let text = InputEvent::Text("a".to_owned());
    let to = InputEvent::PointerMove(Point { x: 1.0, y: 1.0 });
    let cases = [
        (button(true), true, true),
        (scroll.clone(), true, true),
        (key(true), false, true),
        (text.clone(), false, true),
        (button(true), false, false),
        (scroll, false, false),
        (key(true), true, false),
        (text, true, false),
        (button(false), true, false),
        (key(false), false, false),
        (to, true, false),
    ];
    for (event, under_pointer, is_refused) in cases {
        let (reply, sent) = post(event.clone(), under_pointer);
        if is_refused {
            let refused = reply.expect_err("refused");
            assert_eq!(refused.code, EngineCode::PermissionDenied, "{event:?}");
            assert_eq!(sent, 0, "{event:?}");
        } else {
            assert!(reply.is_ok(), "{event:?}");
            assert_eq!(sent, 1, "{event:?}");
        }
    }
}

#[test]
fn only_the_foreground_route_sends() {
    let (mut backend, _guard, script) = assembled(2);
    let window = EDITOR.id();
    for route in [
        Route::Ax,
        Route::BackgroundWindow { window },
        Route::BackgroundPid { pid: 10 },
    ] {
        let input = TaggedInput {
            event: InputEvent::Text("a".to_owned()),
            tag: TAG,
        };
        let refused = backend
            .post_input(&input, route.clone())
            .expect_err("refused");
        assert_eq!(refused.reason, Some(Reason::InputUnsupported), "{route:?}");
    }
    assert_eq!(script.take_log(), [""; 0]);
}

#[test]
fn text_stops_between_two_characters() {
    let (mut backend, _guard, script) = assembled(2);
    let mut asked = 0;
    let delivery = backend.post_text("abc", Route::ForegroundHid, TAG, &mut |_| {
        asked += 1;
        asked == 2
    });
    assert_eq!(
        (delivery.sent, delivery.of, delivery.interrupted),
        (2, 3, true)
    );
    assert_eq!(script.take_log().len(), 2);
}
