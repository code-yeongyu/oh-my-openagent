//! The session cause: under a known inactive session or a known sleeping display a missing or
//! near-black frame names that failure; without it the same pixels are a dark screen.

use omo_computer_core::backend::Target;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::session_state::Tristate;

use super::kit::{refused, shoot, solid, window_target, Answer, ScriptedOs, CLEAR, DARK, FRAME};
use crate::capture::session::SessionCondition;
use crate::capture::types::CaptureFault;
use crate::capture::Capturer;

const INACTIVE: SessionCondition = SessionCondition {
    session_active: Tristate::Known(false),
    ..SessionCondition::UNKNOWN
};
const ASLEEP: SessionCondition = SessionCondition {
    display_asleep: Tristate::Known(true),
    ..SessionCondition::UNKNOWN
};
const LIVE: SessionCondition = SessionCondition {
    session_active: Tristate::Known(true),
    display_asleep: Tristate::Known(false),
};

fn window(session: SessionCondition, elevated: bool, answer: Answer) -> ScriptedOs {
    let mut os = ScriptedOs::new(true);
    os.session = session;
    os.facts.elevated = elevated;
    os.wgc_window = answer;
    os
}

#[test]
fn a_wgc_timeout_names_the_session_cause_only_when_it_is_known() {
    for (session, reason) in [
        (INACTIVE, Reason::NullFrame),
        (ASLEEP, Reason::NullFrame),
        (SessionCondition::UNKNOWN, Reason::Timeout),
        (LIVE, Reason::Timeout),
    ] {
        for elevated in [false, true] {
            let os = window(session, elevated, Err(CaptureFault::Timeout));
            let (reply, calls) = shoot(os, &window_target());
            assert_eq!(refused(reply), (EngineCode::CaptureFailed, Some(reason)));
            assert_eq!(calls, ["wgc_window"], "a timeout has no floor");
        }
        let mut os = ScriptedOs::new(true);
        os.session = session;
        os.wgc_monitor = Some(CaptureFault::Timeout);
        let (reply, _) = shoot(os, &Target::Desktop);
        assert_eq!(refused(reply), (EngineCode::CaptureFailed, Some(reason)));
    }
}

#[test]
fn a_near_black_frame_is_refused_under_the_session_cause_and_kept_without_it() {
    for (session, dark) in [
        (INACTIVE, true),
        (ASLEEP, true),
        (SessionCondition::UNKNOWN, false),
        (LIVE, false),
    ] {
        let mut display = ScriptedOs::new(true);
        display.session = session;
        display.paint = vec![DARK];
        let mut floor = ScriptedOs::new(false);
        floor.session = session;
        floor.paint = vec![DARK];
        for (os, target) in [
            (
                window(session, false, Ok(solid(FRAME, DARK))),
                window_target(),
            ),
            (
                window(session, true, Ok(solid(FRAME, DARK))),
                window_target(),
            ),
            (display, Target::Desktop),
            (floor, Target::Desktop),
        ] {
            let (reply, _) = shoot(os, &target);
            if dark {
                assert_eq!(
                    refused(reply),
                    (EngineCode::CaptureFailed, Some(Reason::BlackFrame))
                );
            } else {
                assert!(reply.is_ok(), "a dark screen is a frame under {session:?}");
            }
        }
    }
}

#[test]
fn the_session_cause_comes_before_elevation() {
    for (answer, reason) in [
        (Err(CaptureFault::NullFrame), Reason::NullFrame),
        (Err(CaptureFault::ItemUnavailable), Reason::NullFrame),
        (Ok(solid(FRAME, CLEAR)), Reason::BlackFrame),
    ] {
        let (reply, calls) = shoot(window(INACTIVE, true, answer), &window_target());
        assert_eq!(refused(reply), (EngineCode::CaptureFailed, Some(reason)));
        assert!(!calls.contains(&"print_window"));
    }
}

#[test]
fn the_session_is_read_once_per_capture() {
    let mut capturer = Capturer::new(ScriptedOs::new(true));
    for expected in 1..=2 {
        capturer
            .capture(&Target::Desktop, &super::kit::OPTIONS)
            .expect("a frame");
        let reads = capturer
            .os()
            .calls
            .iter()
            .filter(|call| **call == "session");
        assert_eq!(reads.count(), expected);
    }
}
