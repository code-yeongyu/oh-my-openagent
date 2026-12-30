//! Opt-in probes of the foreground lease on a disposable hosted Windows desktop. They inject real
//! input, so they refuse to run anywhere else.
#![cfg(windows)]

mod cells;
mod desktop;
#[path = "../front/foremost.rs"]
mod foremost;
#[path = "../front/mod.rs"]
mod front;
mod hooks;
mod probes;
mod signals;
mod timeline;

use std::time::Duration;

use desktop::{bring_to_front, chord, front, pointer, put_pointer, until, within, Fixture};
use hooks::{Hooks, Seen};
use omo_computer_backend_win32::desktop::{PlacementReader, WindowsPlacementReader};
use omo_computer_backend_win32::foreground::Win32Foreground;
use omo_computer_backend_win32::guard::UserInput;
use omo_computer_core::backend::foreground::{Foreground, Origin};
use omo_computer_core::backend::{InputEvent, TaggedInput};
use omo_computer_core::params::{Button, Point};
use timeline::Places;
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

/// As wide as a session's tag, which uses all 64 bits.
const TAG: u64 = 0x9E37_79B9_7F4A_7C15;
const TARGET_LEFT: i32 = 100;
const ORIGIN_LEFT: i32 = 600;
const PRESS: (i32, i32) = (211, 287);
const ORIGIN_POINTER: (i32, i32) = (703, 331);

/// Nobody uses a hosted job's desktop, and these rows arm no guard that could tell.
#[derive(Debug)]
struct NobodyElse;

impl UserInput for NobodyElse {
    fn count(&self) -> Option<u64> {
        Some(0)
    }
}

/// The lease of a desktop nobody else uses.
fn unguarded_lease() -> Win32Foreground {
    let mut lease = Win32Foreground::default();
    lease.set_tag(TAG);
    lease.listen(Box::new(NobodyElse));
    lease
}

fn on_a_disposable_desktop() {
    let environment = std::env::var("RUNNER_ENVIRONMENT");
    assert_eq!(
        environment.as_deref(),
        Ok("github-hosted"),
        "UNMEASURED: these probes inject input and need a disposable desktop"
    );
    // SAFETY: changes how this thread's own calls read coordinates.
    unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
}

/// Presses the target with Shift held, then types one character.
fn press(lease: &mut Win32Foreground, tag: u64) {
    let shift = |down| InputEvent::Key {
        key: "shift".to_owned(),
        down,
    };
    let button = |down| InputEvent::Button {
        button: Button::Left,
        down,
    };
    let at = Point {
        x: f64::from(PRESS.0),
        y: f64::from(PRESS.1),
    };
    for event in [
        InputEvent::PointerMove(at),
        shift(true),
        button(true),
        button(false),
        shift(false),
        InputEvent::Text("\u{e9}".to_owned()),
    ] {
        lease.post(&TaggedInput { event, tag }).expect("posts");
    }
}

fn pointer_delta() -> i32 {
    let (x, y) = pointer();
    (x - ORIGIN_POINTER.0)
        .abs()
        .max((y - ORIGIN_POINTER.1).abs())
}

fn is_handed_back(origin: &Fixture) -> bool {
    front() == origin.hwnd && pointer_delta() <= 1
}

/// The hook check: the press was seen, and all input the engine made carries its tag. Windows
/// hands a mouse hook the low half of a tag and a keyboard hook all of it.
fn all_tagged(seen: &[Seen]) -> bool {
    const LOW_HALF: usize = 0xFFFF_FFFF;
    let tag = usize::try_from(TAG).expect("a 64-bit tag");
    let is_tagged = |seen: &Seen| match *seen {
        Seen::Move { tag: low, .. } | Seen::Mouse { tag: low, .. } => (low ^ tag) & LOW_HALF == 0,
        Seen::Key { tag: whole, .. } => whole == tag,
    };
    seen.iter().filter(|seen| seen.is_press()).count() == 2 && seen.iter().all(is_tagged)
}

fn restore(lease: &mut Win32Foreground, origin: &Origin) -> Origin {
    let observed = lease.origin().expect("the lease reads");
    lease.restore(&observed, origin).expect("the desktop reads")
}

#[test]
#[ignore = "injects input: only the disposable hosted Windows job runs it"]
fn a_leased_press_lands_and_the_desktop_comes_back() {
    on_a_disposable_desktop();
    let target = Fixture::start(TARGET_LEFT);
    let origin = Fixture::start(ORIGIN_LEFT);
    bring_to_front(origin.hwnd);
    put_pointer(ORIGIN_POINTER);
    let hooks = Hooks::start();
    let mut lease = unguarded_lease();

    let before = lease.origin().expect("the origin reads");
    assert_eq!(before.front_window, Some(origin.id()));
    let visit = lease.enter(&target.id()).expect("the target is entered");
    press(&mut lease, TAG);
    let pressed = format!("DOWN Left {} {} Shift", PRESS.0, PRESS.1);
    assert_eq!(target.line(), pressed);
    assert_eq!(target.line(), "CHAR 233");
    println!(
        "LEG lease-press held front_is_target={} pid={} pointer_delta_px={} pressed={pressed:?}",
        front() == target.hwnd,
        visit.pid,
        pointer_delta()
    );
    assert!(
        !is_handed_back(&origin),
        "without a restore nothing is back"
    );

    let after = restore(&mut lease, &before);
    println!(
        "LEG lease-press restored front_is_origin={} pointer_delta_px={} read_back_equal={}",
        front() == origin.hwnd,
        pointer_delta(),
        after == before
    );
    assert!(is_handed_back(&origin));
    assert_eq!(after, before);

    let seen = hooks.up_to_return(ORIGIN_POINTER);
    println!(
        "LEG lease-press hook tag={TAG:#x} all_tagged={} seen={seen:x?}",
        all_tagged(&seen)
    );
    assert!(all_tagged(&seen));

    // The failure case: the same press through the same lease, with the tag at zero.
    lease.enter(&target.id()).expect("the target is entered");
    press(&mut lease, 0);
    assert_eq!(target.line(), pressed);
    assert_eq!(target.line(), "CHAR 233");
    restore(&mut lease, &before);
    assert!(is_handed_back(&origin));
    let seen = hooks.up_to_return(ORIGIN_POINTER);
    println!(
        "LEG lease-press hook tag=0x0 all_tagged={} seen={seen:x?}",
        all_tagged(&seen)
    );
    assert!(!all_tagged(&seen), "the hook check misses untagged input");
}

#[test]
#[ignore = "injects input: only the disposable hosted Windows job runs it"]
fn a_lease_visits_another_desktop_and_comes_back() {
    const CONTROL: u16 = 0x11;
    const D: u16 = 0x44;
    const LEFT: u16 = 0x25;
    const RIGHT: u16 = 0x27;
    const SWITCHES_WITHIN: Duration = Duration::from_secs(2);
    const WINDOWS: u16 = 0x5B;
    on_a_disposable_desktop();
    let origin = Fixture::start(ORIGIN_LEFT);
    bring_to_front(origin.hwnd);
    let mut desktops = WindowsPlacementReader::new().expect("virtual desktops");
    let mut is_here = |window: &Fixture| {
        desktops
            .is_on_current_desktop(window.hwnd)
            .expect("the window's placement")
    };
    chord(&[WINDOWS, CONTROL, D]);
    // Windows Server 2022 opens the desktop and stays where it is.
    if !within(SWITCHES_WITHIN, || !is_here(&origin)) {
        chord(&[WINDOWS, CONTROL, RIGHT]);
    }
    until("a second desktop opened", || !is_here(&origin));
    let target = Fixture::start(TARGET_LEFT);
    until("the target opened on the second desktop", || {
        is_here(&target) && !is_here(&origin)
    });
    chord(&[WINDOWS, CONTROL, LEFT]);
    until("the first desktop came back", || is_here(&origin));
    until("the target stayed on the second desktop", || {
        !is_here(&target)
    });
    bring_to_front(origin.hwnd);
    let mut places = Places::new(desktops, target.hwnd, origin.hwnd);
    places.state().print("before", None);
    let verdict = probes::run(&mut places);
    println!(
        "LEG lease-desktop probes runs={:?} failures={} unmeasured={}",
        verdict.runs,
        verdict.failures.len(),
        verdict.unmeasured.len()
    );
    assert_eq!(
        verdict.unmeasured,
        Vec::<String>::new(),
        "UNMEASURED: the animation setting did not hold: {:?}",
        verdict.unmeasured
    );
    assert_eq!(
        verdict.failures,
        Vec::<String>::new(),
        "entry and restore must succeed under both settings: {:?}",
        verdict.failures
    );
    assert_eq!(
        verdict.runs,
        [3, 3],
        "entry and restore must succeed in every round under both settings"
    );
}
