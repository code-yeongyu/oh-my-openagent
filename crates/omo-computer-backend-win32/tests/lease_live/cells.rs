//! The conformance cells that hold a lease.

use std::time::{Duration, Instant};

use omo_computer_backend_win32::desktop::{PlacementReader, WindowsPlacementReader};
use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::backend::{InputEvent, TaggedInput};
use omo_computer_core::params::{Button, Point};
use serde_json::{json, Value};

use crate::desktop::{bring_to_front, front, put_pointer, Fixture};
use crate::signals::{is_display_on, require_a_readable_clipboard, Signals};
use crate::{
    on_a_disposable_desktop, restore, unguarded_lease, ORIGIN_LEFT, ORIGIN_POINTER, PRESS, TAG,
    TARGET_LEFT,
};

const BETWEEN_LEFT: i32 = 350;
/// How long the origin's own window may take to have its focus back after a restore.
const SETTLE: Duration = Duration::from_secs(2);

/// Presses once and returns how often the target was pressed there.
fn click(target: &Fixture, post: &mut dyn FnMut(InputEvent)) -> Value {
    let button = |down| InputEvent::Button {
        button: Button::Left,
        down,
    };
    post(InputEvent::PointerMove(Point {
        x: f64::from(PRESS.0),
        y: f64::from(PRESS.1),
    }));
    post(button(true));
    post(button(false));
    let pressed = format!("DOWN Left {} {} None", PRESS.0, PRESS.1);
    json!(u32::from(target.line() == pressed))
}

/// Types a word and returns what the target received. A second press would show up in it.
fn type_text(target: &Fixture, post: &mut dyn FnMut(InputEvent)) -> Value {
    const WORD: &str = "conformance";
    post(InputEvent::Text(WORD.to_owned()));
    let received = WORD.chars().map(|_| {
        let line = target.line();
        let code = line
            .strip_prefix("CHAR ")
            .and_then(|code| code.parse().ok());
        code.and_then(char::from_u32).ok_or(line)
    });
    match received.collect::<Result<String, String>>() {
        Ok(word) => json!(word),
        Err(line) => json!(line),
    }
}

type Act = fn(&Fixture, &mut dyn FnMut(InputEvent)) -> Value;

/// Each conformance cell holds a lease of its own and prints what the report judges it by.
#[test]
#[ignore = "injects input: only the disposable hosted Windows job runs it"]
fn leased_cells_leave_the_desktop_as_it_was() {
    on_a_disposable_desktop();
    require_a_readable_clipboard();
    let target = Fixture::start(TARGET_LEFT);
    // Between the two, so that a target left right behind the origin shows.
    let _between = Fixture::start(BETWEEN_LEFT);
    let origin = Fixture::start(ORIGIN_LEFT);
    let mut desktops = WindowsPlacementReader::new().expect("virtual desktops");
    let mut read = || {
        let mut is_here = |window: &Fixture| desktops.is_on_current_desktop(window.hwnd);
        Signals::read(format!(
            "origin_here={:?} target_here={:?}",
            is_here(&origin).ok(),
            is_here(&target).ok()
        ))
    };
    let mut lease = unguarded_lease();
    let cells: [(&str, Act); 2] = [("click", click), ("typeText", type_text)];
    for (action, act) in cells {
        bring_to_front(origin.hwnd);
        put_pointer(ORIGIN_POINTER);
        let before = lease.origin().expect("the origin reads");
        let at_origin = read();

        let started = Instant::now();
        lease.enter(&target.id()).expect("the target is entered");
        let observed = act(&target, &mut |event| {
            let input = TaggedInput { event, tag: TAG };
            lease.post(&input).expect("posts");
        });
        let is_foreground = front() == target.hwnd;
        let is_visible = is_display_on();
        let held = read();
        restore(&mut lease, &before);
        let took = started.elapsed();
        let mut after = read();
        while after != at_origin && started.elapsed() < took + SETTLE {
            std::thread::yield_now();
            after = read();
        }

        let cell = json!({
            "id": format!("windows/console/native/{action}/px/foreground"),
            "observed": {"kind": "delivered"},
            "oracle": {"observed": observed},
            "durationMs": u64::try_from(took.as_millis()).expect("a duration"),
            "observerUnavailable": "no windows recorder in the sentinel yet",
            "lease": {
                "mode": if is_foreground { "foreground" } else { "background" },
                "displayVisible": is_visible,
                "origin": at_origin.json(),
                "afterLease": after.json(),
            },
            "journal": after.unwatched(),
        });
        println!("CELL {cell}");
        println!("LEG lease-cells {action} held={}", held.json());
        assert_ne!(held, at_origin, "the reads miss a held lease");
        assert_eq!(after, at_origin, "the lease left something behind");
    }
}
