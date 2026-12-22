//! Which window counts as the one that appeared.

use omo_computer_core::ax::Slice;
use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{Mac, APP, EDITOR, NEW, OTHER, USER};
use crate::apps::{
    open, Failure, Opened, Request, LAUNCH_DEADLINE_MS, REOPEN_DEADLINE_MS, SETTLE_MS,
};
use crate::ax::seam::AxStatus;

const APPEARED: Opened = Opened::Appeared {
    pid: APP,
    window: 30,
};

#[test]
fn an_application_that_does_not_run_is_launched_and_its_late_window_named() {
    let mut mac = Mac::idle()
        .after(200, |m| m.starts(APP))
        .after(LAUNCH_DEADLINE_MS - 100, |m| m.shows(APP, 30));
    assert_eq!(mac.open(EDITOR), Ok(APPEARED));
    assert_eq!(mac.launched, ["/Applications/Editor.app"]);
    assert_eq!((mac.front, mac.pressed.len()), (Some(USER), 0));
}

#[test]
fn a_running_application_gets_its_window_through_its_menu_and_is_not_launched() {
    let mut mac = Mac::windowless().after(100, |m| m.shows(APP, 30));
    assert_eq!(mac.open(EDITOR), Ok(APPEARED));
    assert_eq!(mac.pressed, [NEW]);
    assert_eq!((mac.front, mac.launched.len()), (Some(USER), 0));
}

#[test]
fn only_a_new_window_of_the_application_that_both_sides_name_counts() {
    type Act = fn(&mut Mac);
    let cases: [(&str, Act, bool); 13] = [
        ("no window", |_| {}, false),
        ("another process's window", |m| m.shows(OTHER, 30), false),
        (
            "another process's window on a hidden Space",
            |m| {
                m.draws(OTHER, 30);
                m.elsewhere.insert(30, true);
            },
            false,
        ),
        ("the window list alone", |m| m.draws(APP, 30), false),
        (
            "accessibility alone",
            |m| m.lists(APP, "AXWindow", Some(30)),
            false,
        ),
        (
            "accessibility names the application itself",
            |m| {
                m.draws(APP, 30);
                m.lists(APP, "AXApplication", Some(30));
            },
            false,
        ),
        (
            "another window's number",
            |m| {
                m.draws(APP, 30);
                m.lists(APP, "AXWindow", Some(31));
            },
            false,
        ),
        (
            "the window that was in sight before",
            |m| m.lists(APP, "AXWindow", Some(20)),
            false,
        ),
        (
            "a menu bar or panel layer",
            |m| {
                m.shows(APP, 30);
                m.drawn(30).layer = 25;
            },
            false,
        ),
        (
            "an empty window",
            |m| {
                m.shows(APP, 30);
                m.drawn(30).bounds.height = 0.0;
            },
            false,
        ),
        (
            "a hidden Space, out of accessibility's reach",
            |m| {
                m.draws(APP, 30);
                m.elsewhere.insert(30, false);
            },
            false,
        ),
        (
            "a hidden Space, reached",
            |m| {
                m.draws(APP, 30);
                m.elsewhere.insert(30, true);
            },
            true,
        ),
        (
            "a hidden window shown again",
            |m| {
                m.drawn(30).on_screen = true;
                m.lists(APP, "AXWindow", Some(30));
            },
            true,
        ),
    ];
    for (case, act, counts) in cases {
        let mut mac = Mac::windowless().after(100, act);
        // An overlay accessibility does not know, and in the last case a window hidden earlier.
        mac.draws(APP, 20);
        if case == "a hidden window shown again" {
            mac.draws(APP, 30);
            mac.drawn(30).on_screen = false;
        }
        let expected = if counts {
            Ok(APPEARED)
        } else {
            Err(Failure::NoWindow)
        };
        assert_eq!(mac.open(EDITOR), expected, "{case}");
    }
}

#[test]
fn a_window_that_another_replaces_starts_the_watch_anew() {
    let mut mac = Mac::windowless()
        .after(100, |m| m.shows(APP, 30))
        .after(300, |m| m.closes(30))
        .after(300, |m| m.shows(APP, 40));
    let (start, window) = (mac.now, 40);
    assert_eq!(mac.open(EDITOR), Ok(Opened::Appeared { pid: APP, window }));
    assert_eq!(mac.now - start, 300 + SETTLE_MS);
}

#[test]
fn a_second_window_does_not_take_the_place_of_the_first() {
    let mut mac = Mac::windowless()
        .after(100, |m| m.shows(APP, 30))
        .after(300, |m| {
            m.shows(APP, 40);
            // In front of the first one.
            let windows = m.windows.as_mut().expect("listed");
            windows.sort_by_key(|w| w.number != 40);
        });
    let start = mac.now;
    assert_eq!(mac.open(EDITOR), Ok(APPEARED));
    assert_eq!(mac.now - start, 100 + SETTLE_MS);
}

#[test]
fn the_wait_ends_at_its_deadline() {
    for (mut mac, deadline) in [
        (Mac::idle(), LAUNCH_DEADLINE_MS),
        (Mac::windowless(), REOPEN_DEADLINE_MS),
    ] {
        let start = mac.now;
        assert_eq!(mac.open(EDITOR), Err(Failure::NoWindow));
        assert_eq!(mac.now - start, deadline);
    }
}

#[test]
fn an_unreadable_front_is_no_success() {
    let mut mac = Mac::windowless().after(100, |m| {
        m.shows(APP, 30);
        m.front = None;
    });
    assert_eq!(mac.open(EDITOR), Err(Failure::NoWindow));
}

#[test]
fn a_press_or_launch_macos_refuses_needs_the_user() {
    let needs_user = Refusal::new(EngineCode::Internal, Reason::LaunchNeedsUser);
    for (answer, expected) in [
        (
            AxStatus::Unsupported,
            Err(Failure::Refused(needs_user.clone())),
        ),
        (AxStatus::Gone, Err(Failure::Refused(needs_user.clone()))),
        // The press may time out while the application is opening the window.
        (AxStatus::Failed, Ok(APPEARED)),
    ] {
        let mut mac = Mac::windowless().after(100, |m| m.shows(APP, 30));
        mac.press_answer = answer;
        assert_eq!(mac.open(EDITOR), expected, "{answer:?}");
    }
    let mut mac = Mac::idle();
    mac.launchable = false;
    assert_eq!(mac.open(EDITOR), Err(Failure::Refused(needs_user)));
}

#[test]
fn a_stopped_call_ends_at_the_next_read() {
    let mut mac = Mac::windowless();
    mac.menu = Slice::Read(vec![super::kit::item(NEW, 1, "newWindow:", None)]);
    let start = mac.now;
    let mut asked = 0;
    let request = Request {
        target: EDITOR,
        admit: &mut |_| Ok(()),
        interrupted: &mut || {
            asked += 1;
            asked > 3
        },
    };
    assert_eq!(open(&mut mac, request), Err(Failure::Interrupted));
    assert!(mac.now - start < 100, "{} ms", mac.now - start);
}
