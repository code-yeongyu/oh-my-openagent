//! The settle watcher: each of the four handlers wakes the feed, a handler that did not take
//! leaves its kind silent until the retry registers it, focus is registered once, and a closed
//! window is disarmed.

use omo_computer_core::backend::{AxEvent, SettleSource};

use super::kit::FakeUia;
use super::wait_for;
use crate::uia::handlers::{
    automation_kind, property_kind, structure_kind, Handler, HandlerSet, FOCUS_KIND,
};
use crate::uia::WinUia;

const WINDOW_OPENED: i32 = 20_016;
const WINDOW_CLOSED: i32 = 20_017;
const NAME: i32 = 30_005;
const CHILD_ADDED: i32 = 0;

fn one_window() -> FakeUia {
    let mut fake = FakeUia::default();
    fake.window(7, 70, 100);
    fake
}

fn event(kind: &str, window: &str) -> AxEvent {
    AxEvent {
        kind: kind.to_owned(),
        window: window.to_owned(),
    }
}

#[test]
fn unrelated_callbacks_neither_match_nor_extend_the_fixture_deadline() {
    let mut fake = one_window();
    fake.script(5, Handler::Focus, FOCUS_KIND.to_owned(), Some(8));
    fake.script(9, Handler::Property, property_kind(NAME), Some(7));
    fake.script(11, Handler::Focus, FOCUS_KIND.to_owned(), Some(7));
    let mut uia = WinUia::new(fake);
    uia.busy("7").expect("arms the watch");
    assert_eq!(wait_for(&mut uia, ("7", "FocusChanged"), 10), None);
    assert_eq!(uia.server().now, 10);
    assert_eq!(wait_for(&mut uia, ("7", "FocusChanged"), 10), Some(1));
}

#[test]
fn each_of_the_four_handlers_wakes_the_watch() {
    let mut fake = one_window();
    fake.script(
        10,
        Handler::Automation,
        automation_kind(WINDOW_OPENED),
        Some(7),
    );
    fake.script(20, Handler::Focus, FOCUS_KIND.to_owned(), Some(7));
    fake.script(30, Handler::Property, property_kind(NAME), Some(7));
    fake.script(40, Handler::Structure, structure_kind(CHILD_ADDED), Some(7));
    let mut uia = WinUia::new(fake);
    uia.busy("7").expect("arms the watch");
    assert_eq!(uia.server().watch_calls, vec![(7, HandlerSet::ALL)]);
    for (kind, at) in [
        ("WindowOpened", 10),
        ("FocusChanged", 20),
        ("PropertyChanged:Name", 30),
        ("StructureChanged:ChildAdded", 40),
    ] {
        assert_eq!(uia.wait_event(1_000), Ok(Some(event(kind, "7"))), "{kind}");
        assert_eq!(uia.server().now, at, "woken at the callback, not later");
    }
    assert_eq!(uia.wait_event(1_000), Ok(None));
    assert_eq!(
        uia.server().now,
        1_000,
        "waited to the deadline, never past it"
    );
}

#[test]
fn a_handler_that_did_not_take_leaves_its_kind_silent_until_the_retry() {
    let mut fake = one_window();
    fake.refuse = HandlerSet::of(&[Handler::Structure]);
    fake.script(10, Handler::Structure, structure_kind(CHILD_ADDED), Some(7));
    let mut uia = WinUia::new(fake);
    uia.busy("7").expect("first read");
    assert!(!uia.watch.armed(7), "three of four is not armed");
    assert_eq!(
        uia.wait_event(100),
        Ok(None),
        "no structure handler: the structure change times out"
    );
    uia.busy("7").expect("second read");
    assert_eq!(
        uia.server().watch_calls[1],
        (7, HandlerSet::of(&[Handler::Structure])),
        "only the missing handler is asked for again"
    );
    assert!(uia.watch.armed(7));
    uia.server_mut().script(
        150,
        Handler::Structure,
        structure_kind(CHILD_ADDED),
        Some(7),
    );
    assert_eq!(
        uia.wait_event(1_000),
        Ok(Some(event("StructureChanged:ChildAdded", "7")))
    );
    uia.busy("7").expect("third read");
    assert_eq!(
        uia.server().watch_calls.len(),
        2,
        "an armed window is not registered again"
    );
}

#[test]
fn focus_is_registered_once_for_every_window() {
    let mut fake = one_window();
    fake.window(8, 80, 200);
    fake.script(10, Handler::Focus, FOCUS_KIND.to_owned(), Some(8));
    let mut uia = WinUia::new(fake);
    uia.busy("7").expect("window 7");
    uia.busy("8").expect("window 8");
    let without_focus = HandlerSet::ALL.without(HandlerSet::of(&[Handler::Focus]));
    assert_eq!(
        uia.server().watch_calls,
        vec![(7, HandlerSet::ALL), (8, without_focus)]
    );
    assert!(uia.watch.armed(8));
    assert_eq!(uia.wait_event(100), Ok(Some(event("FocusChanged", "8"))));
}

#[test]
fn a_closed_window_is_disarmed_and_armed_afresh_when_read_again() {
    let mut fake = one_window();
    fake.script(
        10,
        Handler::Automation,
        automation_kind(WINDOW_CLOSED),
        Some(7),
    );
    let mut uia = WinUia::new(fake);
    uia.busy("7").expect("arms");
    assert_eq!(uia.wait_event(100), Ok(Some(event("WindowClosed", "7"))));
    assert_eq!(uia.server().unwatched, vec![7]);
    assert!(!uia.watch.armed(7));
    uia.busy("7").expect("a window reusing the HWND");
    let without_focus = HandlerSet::ALL.without(HandlerSet::of(&[Handler::Focus]));
    assert_eq!(uia.server().watch_calls[1], (7, without_focus));
}

#[test]
fn an_unattributed_change_still_wakes_with_no_window() {
    let mut fake = one_window();
    fake.script(5, Handler::Focus, FOCUS_KIND.to_owned(), None);
    let mut uia = WinUia::new(fake);
    uia.busy("7").expect("arms");
    assert_eq!(uia.wait_event(100), Ok(Some(event("FocusChanged", ""))));
}
