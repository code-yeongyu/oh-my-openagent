//! The stop chord: when there is one, whose it is, and that it comes back with the portal.

use super::*;
use crate::portal::shortcuts::STOP;

#[test]
fn a_stop_path_nobody_listens_on_is_deaf() {
    for script in [
        Script {
            stop: Answer::Absent,
            ..Script::default()
        },
        Script {
            stop: Answer::No,
            ..Script::default()
        },
        Script {
            stop: Answer::Error,
            ..Script::default()
        },
        Script {
            stop_keys: "",
            ..Script::default()
        },
        Script {
            registry: Answer::No,
            ..Script::default()
        },
        Script {
            taken: true,
            ..Script::default()
        },
    ] {
        let mut rig = rig_with(script, true);
        assert_eq!(rig.backend.stop_listener().err(), Some(DEAF));
        rig.nothing_is_open();
    }
    let mut rig = rig();
    rig.backend
        .set_stop_chord(Some("ctrl+f9"))
        .expect("spelled");
    let mut stop = rig.backend.stop_listener().expect("stop chord");
    assert_eq!(rig.count("BindShortcuts omo-computer-stop CTRL+F9"), 1);
    assert_eq!(stop.poll_stop(), Ok(false));
    rig.portal.unbind(STOP);
    rig.hears("the change", |shared| !shared.chord);
    assert_eq!(stop.poll_stop(), Err(DEAF));
    assert_eq!(rig.backend.set_stop_chord(Some("escape")), Err(DEAF));
}

#[test]
fn a_name_the_portal_already_had_is_not_the_engines() {
    let script = Script {
        registry: Answer::Error,
        ..Script::default()
    };
    let mut rig = rig_with(script, true);
    let seat = rig.backend.seat.as_ref().expect("a seat");
    assert!(!seat.portal().offers().shortcuts);
    assert_eq!(rig.backend.stop_listener().err(), Some(DEAF));
}

#[test]
fn a_session_the_desktop_closes_takes_the_chord_with_it() {
    let mut rig = rig();
    rig.arm();
    rig.portal.revoke("shortcuts");
    rig.hears("the end of the session", |shared| !shared.chord);
    let stop = rig.stop.as_mut().expect("armed");
    assert_eq!(stop.poll_stop(), Err(DEAF));
}

#[test]
fn a_stop_path_is_deaf_once_the_portal_is_gone() {
    let mut rig = rig();
    rig.arm();
    std::mem::replace(&mut rig.portal, no_portal()).stop();
    rig.hears("the portal's end", |shared| !shared.chord);
    let stop = rig.stop.as_mut().expect("armed");
    assert_eq!(stop.poll_stop(), Err(DEAF));
    assert_eq!(rig.backend.stop_listener().err(), Some(DEAF));
}

/// Nothing is waited for between the two portals: arming may come before the engine has heard of
/// either change, or after.
#[test]
fn a_portal_that_is_started_again_gives_the_stop_chord_back() {
    for heard_of_it in [false, true] {
        let mut rig = rig();
        rig.arm();
        rig.restart_portal(Script::default());
        if heard_of_it {
            rig.hears("the end of the first one", |shared| !shared.chord);
            let stop = rig.stop.as_mut().expect("armed");
            assert_eq!(stop.poll_stop(), Err(DEAF));
        }
        rig.arm();
        rig.only_the_chord_is_open();
        rig.portal.press(STOP);
        rig.hears("the press", |shared| shared.stop);
        let stop = rig.stop.as_mut().expect("armed");
        assert_eq!(stop.poll_stop(), Ok(true));
        assert_eq!(stop.poll_stop(), Ok(false));
    }
}

#[test]
fn a_portal_from_before_the_registry_still_gives_a_stop_chord() {
    let script = Script {
        registry: Answer::Absent,
        kde: false,
        ..Script::default()
    };
    rig_with(script, true).arm();
}

#[test]
fn arming_again_leaves_a_chord_that_is_heard() {
    let mut rig = rig();
    rig.arm();
    rig.arm();
    assert_eq!(rig.open_sessions(), ["shortcuts"]);
    rig.portal.press(STOP);
    rig.hears("the press", |shared| shared.stop);
    let stop = rig.stop.as_mut().expect("armed");
    assert_eq!(stop.poll_stop(), Ok(true));
}

#[test]
fn a_second_engine_does_not_take_the_first_ones_chord() {
    let mut rig = rig();
    rig.arm();
    let link = Arc::new(Link::new().expect("link"));
    let portal = crate::portal::Portal::connect(&rig.bus.address, Arc::clone(&link), CALL);
    let portal = Arc::new(portal.expect("the same portal"));
    let arm = || {
        PortalStop::arm(
            Arc::clone(&link),
            Arc::clone(&portal),
            "CTRL+ALT+SHIFT+Escape",
        )
    };
    assert_eq!(arm().err(), Some(DEAF));
    assert_eq!(rig.count("CreateSession"), 1, "nothing was asked for");
    assert_eq!(rig.shortcuts(), [STOP]);
    rig.stop = None;
    assert!(arm().is_ok());
}

#[test]
fn a_key_press_forged_by_another_program_is_not_the_users() {
    let mut rig = rig();
    rig.arm();
    rig.portal.forge(&rig.bus.address, STOP);
    // The answer to a request comes after the signal, on the same connection.
    let seat = rig.backend.seat.as_ref().expect("a seat");
    seat.portal().screenshot().expect("an answer");
    assert_eq!(rig.stop.as_mut().expect("armed").poll_stop(), Ok(false));
}
