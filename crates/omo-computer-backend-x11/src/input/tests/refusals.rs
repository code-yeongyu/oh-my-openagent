//! What is refused with nothing sent.

use super::super::toolkit::{admits, Evidence};
use super::*;
use omo_computer_backend_atspi::process::{ClientProcess, ProcessFacts};

#[test]
fn a_window_that_changed_hands_takes_nothing() {
    let other = ClientProcess { pid: 5151, ..OWNER };
    let reborn = ClientProcess {
        facts: ProcessFacts {
            start: 778,
            elevated: false,
        },
        ..OWNER
    };
    let changed = Refusal::new(EngineCode::WindowNotFound, Reason::IdentityChanged);
    for owner in [other, reborn] {
        let mut rig = Rig::at_scale(1.0);
        rig.server.scene().clients.insert(TARGET, owner);
        assert_eq!(rig.post(aim()), Err(changed.clone()));

        let mut rig = Rig::at_scale(1.0);
        rig.post(aim()).expect("still its own");
        rig.post(button(true)).expect("held");
        rig.server.scene().clients.insert(TARGET, owner);
        assert_eq!(rig.post(button(false)), Err(changed.clone()));
        assert!(rig.clicks().is_empty());
    }
}

#[test]
fn a_window_the_listing_does_not_show_is_not_a_target() {
    let mut rig = Rig::at_scale(1.0);
    rig.listed.clear();
    assert_eq!(
        rig.post(aim()),
        Err(Refusal::bare(EngineCode::WindowNotFound))
    );
    let gone = Rig::at_scale(1.0);
    gone.server.scene().clients.clear();
    let mut gone = gone;
    assert_eq!(
        gone.post(aim()),
        Err(Refusal::bare(EngineCode::WindowNotFound))
    );
}

#[test]
fn a_foreign_window_embedded_in_the_target_takes_nothing() {
    let mut rig = Rig::at_scale(1.0);
    rig.server
        .scene()
        .clients
        .insert(BUTTON, ClientProcess { pid: 5151, ..OWNER });
    assert_eq!(rig.post(aim()), Err(background(Reason::TargetUnknown)));
}

#[test]
fn another_users_window_takes_nothing() {
    let mut rig = Rig::at_scale(1.0);
    let elevated = ClientProcess {
        facts: ProcessFacts {
            start: 777,
            elevated: true,
        },
        ..OWNER
    };
    rig.server.scene().clients.insert(TARGET, elevated);
    rig.listed.insert(
        TARGET,
        ListedWindow {
            process: elevated,
            scale: 1.0,
        },
    );
    assert_eq!(rig.post(aim()), Err(background(Reason::Toolkit)));
}

#[test]
fn a_window_that_moved_under_the_press_takes_nothing() {
    let mut rig = Rig::at_scale(1.0);
    rig.post(aim()).expect("aim");
    rig.post(button(true)).expect("press");
    rig.server.scene().rect.x += 5;
    let moved = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::Superseded);
    assert_eq!(rig.post(button(false)), Err(moved));
    assert!(rig.clicks().is_empty());
}

#[test]
fn a_point_off_the_window_or_off_the_protocol_is_refused() {
    let outside = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::OutsideFrame);
    for (x, y) in [
        (299.0, 220.0),
        (500.0, 220.0),
        (310.0, 300.0),
        (40_000.0, 220.0),
        (f64::NAN, 220.0),
    ] {
        let mut rig = Rig::at_scale(1.0);
        assert_eq!(
            rig.post(InputEvent::PointerMove(Point { x, y })),
            Err(outside.clone()),
            "{x},{y}"
        );
    }
}

#[test]
fn a_point_that_is_no_number_is_not_the_corner_of_the_screen() {
    let mut rig = Rig::at_scale(1.0);
    rig.server.scene().rect.x = -10;
    rig.server.scene().rect.y = -10;
    let outside = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::OutsideFrame);
    let point = Point {
        x: f64::NAN,
        y: 5.0,
    };
    assert_eq!(rig.post(InputEvent::PointerMove(point)), Err(outside));
}

#[test]
fn a_hidden_window_takes_nothing() {
    for (viewable, minimized) in [(false, false), (true, true)] {
        let mut rig = Rig::at_scale(1.0);
        rig.server.scene().viewable = viewable;
        rig.server.scene().minimized = minimized;
        assert_eq!(rig.post(aim()), Err(background(Reason::Windowless)));
    }
}

#[test]
fn a_client_that_ignores_sent_events_is_refused_at_the_first_event() {
    let mapped = |names: &[&str]| Evidence {
        libraries: names.iter().map(|name| (*name).to_owned()).collect(),
        ..Evidence::default()
    };
    let xterm = Evidence {
        executable: "xterm".into(),
        ..mapped(&["libXt.so.6"])
    };
    let chromium = Evidence {
        chromium_helpers: true,
        ..mapped(&["libXt.so.6"])
    };
    let table = [
        (Some(mapped(&["libgtk-3.so.0"])), Reason::Toolkit),
        (
            Some(mapped(&["libgtk-3.so.0", "libXt.so.6"])),
            Reason::Toolkit,
        ),
        (Some(mapped(&["libQt6Core.so.6"])), Reason::Toolkit),
        (Some(xterm), Reason::Toolkit),
        (Some(chromium), Reason::ChromiumElectron),
        (Some(Evidence::default()), Reason::Toolkit),
        (None, Reason::Toolkit),
    ];
    for (evidence, reason) in table {
        let mut rig = Rig::at_scale(1.0);
        rig.server.scene().evidence.clone_from(&evidence);
        assert_eq!(rig.post(aim()), Err(background(reason)), "{evidence:?}");
    }
    for toolkit in ["libXt.so.6", "libtk8.6.so", "libtcl9tk9.0.so"] {
        assert_eq!(admits(&mapped(&[toolkit])), Ok(()), "{toolkit}");
    }
}

#[test]
fn a_window_nobody_listens_to_buttons_on_is_refused() {
    let mut rig = Rig::at_scale(1.0);
    rig.server.scene().listens = false;
    assert_eq!(rig.post(aim()), Err(background(Reason::Toolkit)));
}

#[test]
fn keys_drags_wheels_and_other_routes_are_refused_with_nothing_sent() {
    let mut rig = Rig::at_scale(1.0);
    rig.post(aim()).expect("aim");
    let key = InputEvent::Key {
        key: "a".into(),
        down: true,
    };
    for event in [InputEvent::Text("a".into()), key] {
        assert_eq!(rig.post(event), Err(background(Reason::KeyRouteUnproven)));
    }
    assert_eq!(
        rig.post(InputEvent::Scroll { dx: 0.0, dy: 1.0 }),
        Err(background(Reason::PointerHw))
    );
    let unsupported = Refusal::new(EngineCode::Internal, Reason::InputUnsupported);
    let routes = [
        (Route::ForegroundHid, unsupported),
        (
            Route::BackgroundPid { pid: 4242 },
            background(Reason::TargetUnknown),
        ),
        (
            Route::Ax,
            Refusal::new(EngineCode::AxUnsupported, Reason::PerformUnsupported),
        ),
    ];
    for (route, refusal) in routes {
        assert_eq!(
            rig.pointer.post(&aim(), &route, &rig.listed),
            Err(refusal),
            "{route:?}"
        );
    }
    assert!(rig.clicks().is_empty());
}

#[test]
fn every_refusal_has_its_row_in_the_error_table() {
    let refusals = [
        background(Reason::KeyRouteUnproven),
        background(Reason::PointerHw),
        background(Reason::TargetUnknown),
        background(Reason::Toolkit),
        background(Reason::ChromiumElectron),
        background(Reason::Windowless),
        Refusal::new(EngineCode::WindowNotFound, Reason::IdentityChanged),
        Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::Superseded),
        Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::OutsideFrame),
    ];
    for refusal in refusals {
        assert!(refusal.row().is_ok(), "{refusal:?}");
    }
}
