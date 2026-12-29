//! Native delivery through the same compositor as the portal tests, without a bus.
use super::super::seat::Native;
use super::*;
use crate::peers::compositor::Input;
use crate::peers::sway::{FakeRunner, FakeSway};
use crate::screens::Screens;
use crate::sway::SwaySocket;
use omo_computer_core::backend::InputEvent;
use omo_computer_core::params::Button;
use omo_computer_core::paths::Roots;
use omo_computer_session::Session;
use serde_json::json;

fn desktop(runner: FakeRunner, keyboard: bool) -> (WaylandBackend, Compositor, FakeSway) {
    let (ours, theirs) = UnixStream::pair().unwrap();
    let compositor = Compositor::start(theirs, vec![LEFT, RIGHT], true);
    let sway = FakeSway::start();
    let ipc = SwaySocket::connect(&sway.path).unwrap();
    assert!(ipc.same_compositor(&ours));
    let link = Arc::new(Link::new().unwrap());
    let (screens, pointer, _) = Screens::connect(ours, &link, true).unwrap();
    let native = Native {
        ipc: Arc::new(ipc),
        path: sway.path.clone(),
        pointer,
        runner: Box::new(runner),
        grim: true,
        keyboard,
    };
    let seat = Seat {
        link,
        service: Service::Sway(Box::new(native)),
        screens: Arc::new(screens),
    };
    (
        WaylandBackend::with(Some(seat), None, None),
        compositor,
        sway,
    )
}

#[test]
fn only_foreground_pointer_events_reach_the_wire_and_drop_lifts_buttons() {
    let runner = FakeRunner::new(vec![]);
    let record = runner.recorder();
    let (mut backend, compositor, _sway) = desktop(runner, false);
    let tagged = |event| TaggedInput { event, tag: 1 };
    let movement = tagged(InputEvent::PointerMove(Point { x: 5000., y: -3. }));
    for route in [
        Route::BackgroundWindow {
            window: "12".into(),
        },
        Route::BackgroundPid { pid: 2468 },
        Route::Ax,
    ] {
        assert_eq!(
            backend.post_input(&movement, route.clone()),
            Err(NO_TARGETING)
        );
        let typed = backend.post_text("hi", route, 1, &mut |_| false);
        assert_eq!((typed.sent, typed.refusal), (0, Some(NO_TARGETING)));
    }
    for event in [
        InputEvent::Key {
            key: "ctrl".into(),
            down: true,
        },
        InputEvent::Text("hi".into()),
    ] {
        assert_eq!(
            backend.post_input(&tagged(event), Route::ForegroundHid),
            Err(NO_INPUT)
        );
    }
    let typed = backend.post_text("hi", Route::ForegroundHid, 1, &mut |_| false);
    assert_eq!((typed.sent, typed.refusal), (0, Some(NO_INPUT)));
    assert!(record.spawns().is_empty());
    for input in [
        movement,
        tagged(InputEvent::Button {
            button: Button::Left,
            down: true,
        }),
        tagged(InputEvent::Scroll { dx: 1., dy: -2. }),
    ] {
        assert_eq!(
            backend.post_input(&input, Route::ForegroundHid),
            Ok(Delivered { count: 1, of: 1 })
        );
    }
    drop(backend);
    let glass = compositor.glass.wait("pointer destruction", |g| {
        g.input.last() == Some(&Input::Destroy)
    });
    assert_eq!(
        glass.input,
        [
            Input::Move(279, 0, 280, 100),
            Input::Frame,
            Input::Button(0x110, 1),
            Input::Frame,
            Input::Axis(0, -2.),
            Input::Axis(1, 1.),
            Input::Frame,
            Input::Button(0x110, 0),
            Input::Frame,
            Input::Destroy
        ]
    );
}

#[test]
fn the_session_refuses_modifier_clicks_before_motion_and_stops_on_a_binding() {
    let runner = FakeRunner::new(vec![
        FakeRunner::png(320, 200, [0; 4]),
        FakeRunner::png(120, 90, [0; 4]),
    ]);
    let record = runner.recorder();
    let (mut backend, compositor, sway) = desktop(runner, true);
    assert_eq!(backend.intervention().unwrap().frontmost_pid(), Some(2468));
    backend.consent = Some(json!({"stopHotkey":null}));
    let dir = tempfile::tempdir().unwrap();
    let roots = Roots {
        state: dir.path().join("state"),
        runtime: dir.path().join("run"),
    };
    let mut session = Session::for_roots(Box::new(backend), &roots);
    session
        .open(serde_json::from_value(json!({"reportMode":"object"})).unwrap())
        .unwrap();
    session
        .stop_path_start_checked(serde_json::from_value(json!({})).unwrap())
        .unwrap();
    session.control_grant(serde_json::from_value(json!({"reason":"test"})).unwrap());
    session.capture_frame("desktop", false, None).unwrap();
    let refused = session
        .click(
            serde_json::from_value(json!({"target":"desktop","x":5,"y":5,"modifiers":["ctrl"]}))
                .unwrap(),
        )
        .unwrap_err();
    assert_eq!(
        refused.refusal,
        Refusal::new(EngineCode::StopPathUnavailable, Reason::NoListener)
    );
    assert_eq!(refused.stamps.delivered, None);
    sway.send_binding_event(r#"{"binding":{"input_type":"keyboard","symbol":"Escape","event_state_mask":["Shift","Control","Mod1"]}}"#);
    let refused = session
        .type_text(serde_json::from_value(json!({"target":"desktop","text":"abc"})).unwrap())
        .unwrap_err();
    assert_eq!(
        refused.refusal,
        Refusal::new(EngineCode::Suspended, Reason::Hotkey)
    );
    drop(session);
    assert!(record.spawns().is_empty());
    assert_eq!(
        compositor
            .glass
            .wait("release", |g| g.input.last() == Some(&Input::Destroy))
            .input,
        [Input::Destroy]
    );
}
#[test]
fn text_is_typed_through_wtype_and_counted_in_scalars() {
    let runner = FakeRunner::new(vec![]);
    let record = runner.recorder();
    let (mut backend, _compositor, _sway) = desktop(runner, true);
    let typed = backend.post_text("héllo", Route::ForegroundHid, 1, &mut |_| false);
    assert_eq!((typed.sent, typed.of, typed.interrupted), (5, 5, false));
    assert_eq!(typed.refusal, None);
    assert_eq!(
        record.spawns(),
        vec![vec!["--".to_owned(), "héllo".to_owned()]]
    );
    let empty = backend.post_text("", Route::ForegroundHid, 1, &mut |_| true);
    assert_eq!(
        (empty.sent, empty.of, empty.interrupted),
        (0, 0, false),
        "an empty stroke consults no gate"
    );
    assert_eq!(record.spawns().len(), 1);
}

#[test]
fn a_stop_before_typing_spawns_nothing_and_a_stop_during_typing_kills_the_child() {
    let mut runner = FakeRunner::new(vec![]);
    runner.queue_child(1000, 0);
    let record = runner.recorder();
    let (mut backend, _compositor, _sway) = desktop(runner, true);
    let typed = backend.post_text("hello", Route::ForegroundHid, 1, &mut |_| true);
    assert_eq!(
        (typed.sent, typed.interrupted, typed.refusal),
        (0, true, None)
    );
    assert!(
        record.spawns().is_empty(),
        "an already refusing gate spawns nothing"
    );

    let mut gates = 0;
    let typed = backend.post_text("hello", Route::ForegroundHid, 1, &mut |_| {
        gates += 1;
        gates > 1
    });
    assert_eq!((typed.sent, typed.interrupted), (0, true));
    assert_eq!(
        record.child_states(),
        vec![crate::peers::sway::FakeChildState {
            polls: 1,
            killed: true,
            exit: 1
        }]
    );
}

#[test]
fn the_backend_arms_the_default_and_any_bindable_chord_and_reads_deaf_for_others() {
    let (mut backend, _compositor, sway) = desktop(FakeRunner::new(vec![]), false);
    assert_eq!(backend.set_stop_chord(None), Ok(()));
    assert_eq!(backend.set_stop_chord(Some("ctrl+shift+f9")), Ok(()));
    assert_eq!(
        backend.set_stop_chord(Some("ctrl+")),
        Err(Refusal::new(EngineCode::StopPathUnavailable, Reason::Deaf))
    );
    let mut listener = backend.stop_listener().expect("listener");
    sway.send_binding_event(r#"{"binding":{"input_type":"keyboard","symbol":"Escape","event_state_mask":["Shift","Control","Mod1"]}}"#);
    assert!(!listener
        .poll_stop()
        .expect("the default chord no longer arms"));
    sway.send_binding_event(r#"{"binding":{"input_type":"keyboard","symbol":"F9","event_state_mask":["Shift","Control"]}}"#);
    assert!(
        listener.poll_stop().expect("the armed chord latches"),
        "a refused chord armed nothing, the earlier one stays"
    );
}
