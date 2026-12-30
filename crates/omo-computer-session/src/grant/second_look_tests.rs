//! An event during a drag must not leave input for the restored desktop.
use omo_computer_backend_fake::RecordingSink;
use omo_computer_core::results::ConsentFault;
use serde_json::{json, Value};

use super::handed_tests::view;
use super::input_guard_rig::{Rig, CANCELLED, STOPPED};
use super::session_tests::{capture, params, reason};
use crate::consent::ConsentSource;

type Reason = Option<(&'static str, Option<&'static str>)>;

const START: &str = "pointer_move x=5 y=5";
const END: &str = "pointer_move x=9 y=9";
const HIDE: &str = "presence hide";
const WITHDRAWN: Reason = Some(("ControlRequired", Some("authority_changed")));
const DOWN: &str = "button left down=true";
const UP: &str = "button left down=false";

/// The second read falls in the old second look, or at the next boundary with one look.
struct SecondRead {
    sink: RecordingSink,
    after: &'static str,
    reads: u32,
    event: Box<dyn FnMut() -> Value + Send>,
    now: Value,
}

impl ConsentSource for SecondRead {
    fn read(&mut self) -> Result<Value, ConsentFault> {
        if self
            .sink
            .lines()
            .iter()
            .any(|line| line.ends_with(self.after))
        {
            self.reads += 1;
            if self.reads == 2 {
                self.now = (self.event)();
            }
        }
        Ok(self.now.clone())
    }
}

type Event = fn(&Rig) -> Box<dyn FnMut() -> Value + Send>;

fn cancel(rig: &Rig) -> Box<dyn FnMut() -> Value + Send> {
    let cancel = rig.s.cancel_handle();
    Box::new(move || {
        cancel.request();
        view(&json!({}))
    })
}

/// The input of the timeline is due.
fn input(rig: &Rig) -> Box<dyn FnMut() -> Value + Send> {
    let clock = rig.fake.clock();
    Box::new(move || {
        clock.advance(5000);
        view(&json!({}))
    })
}

fn lost_border(rig: &Rig) -> Box<dyn FnMut() -> Value + Send> {
    let fake = rig.fake.handle();
    Box::new(move || {
        fake.lose_presence_at(0);
        view(&json!({}))
    })
}

fn withdrawal(_: &Rig) -> Box<dyn FnMut() -> Value + Send> {
    Box::new(|| view(&json!({"grants": ["computer:read"]})))
}

fn rig(key: Option<&str>, after: &'static str, event: Event) -> Rig {
    let timeline = key.map(|kind| json!({"t_ms": 5000, "kind": kind}));
    let mut rig = Rig::scripted(json!({
        "input_tap_timeline": timeline.into_iter().collect::<Vec<_>>()
    }));
    let event = event(&rig);
    rig.s.set_consent_source(Box::new(SecondRead {
        sink: rig.sink.clone(),
        after,
        reads: 0,
        event,
        now: view(&json!({})),
    }));
    rig.s.control_acquire().expect("lease");
    rig
}

fn drag(mut rig: Rig, target: &str, expected: Reason, order: &[&str]) {
    capture(&mut rig.s, target);
    let drag = json!({"target": target, "from": {"x": 5, "y": 5}, "to": {"x": 9, "y": 9}});
    let result = rig.s.drag(params(drag));
    let lines = rig.sink.lines();
    assert_eq!(reason(&result), expected, "{lines:#?}");
    assert!(!rig.s.holds_lease(), "{lines:#?}");
    let trace: Vec<_> = lines
        .iter()
        .filter_map(|line| {
            if line.starts_with("post_input ") {
                Some(line.splitn(4, ' ').nth(3).expect("posted event"))
            } else if line == HIDE || line.starts_with("released ") {
                Some(line.as_str())
            } else {
                None
            }
        })
        .collect();
    assert_eq!(trace, order, "{lines:#?}");
}

fn foreground(key: Option<&str>, event: Event, expected: Reason) {
    drag(
        rig(key, START, event),
        "desktop",
        expected,
        &[START, DOWN, UP, HIDE],
    );
    drag(
        rig(key, DOWN, event),
        "desktop",
        expected,
        &[START, DOWN, END, UP, HIDE],
    );
}

#[test]
fn foreground_cancel() {
    foreground(None, cancel, CANCELLED);
}

#[test]
fn foreground_user_key() {
    foreground(Some("key"), input, Some(("UserIntervened", None)));
}

#[test]
fn foreground_escape() {
    foreground(Some("escape"), input, STOPPED);
}

#[test]
fn foreground_lost_border() {
    foreground(
        None,
        lost_border,
        Some(("ControlRequired", Some("no_presence_surface"))),
    );
}

#[test]
fn foreground_withdrawal_with_button_down() {
    drag(
        rig(None, DOWN, withdrawal),
        "desktop",
        WITHDRAWN,
        &[START, DOWN, END, UP, HIDE],
    );
}

#[test]
fn background_cancel() {
    drag(rig(None, START, cancel), "1", CANCELLED, &[START, HIDE]);
}

#[test]
fn background_escape() {
    drag(
        rig(Some("escape"), START, input),
        "1",
        STOPPED,
        &[START, HIDE],
    );
}

#[test]
fn a_user_key_ends_only_the_earlier_lease() {
    drag(
        rig(Some("key"), START, input),
        "1",
        None,
        &[START, HIDE, DOWN, END, UP],
    );
}
