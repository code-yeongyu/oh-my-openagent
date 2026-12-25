//! The probe set of a desktop visit, run on both architectures after the row's own checks:
//! three rounds of P1, P2 and P3, each from a keyboard return to the origin's desktop.

use std::time::{Duration, Instant};

use crate::desktop::{activate, front};
use crate::timeline::{print_client_area_animation, return_to_origin, wait_until, watch, Places};

const ROUNDS: usize = 3;
const WATCH: Duration = Duration::from_secs(2);
const HAND_BACK_AFTER: Duration = Duration::from_millis(250);
const FRONT_PATIENCE: Duration = Duration::from_millis(1_000);
const P2_DELAY: Duration = Duration::from_millis(2_000);
const P3_DELAYS_MS: [u64; 4] = [100, 250, 500, 1_000];

/// Runs P1, P2 and P3 three times; every probe starts from the origin's desktop in front.
pub fn run(places: &mut Places, tag: u64) {
    print_client_area_animation();
    for round in 1..=ROUNDS {
        p1(round, places, tag);
        p2(round, places, tag);
        p3(round, places, tag);
    }
}

/// Returns to the origin and verifies the start state; `None` (printed INVALID) when it is wrong.
fn start(label: &str, places: &mut Places) -> Option<Instant> {
    let landed = return_to_origin(places);
    let state = places.state();
    if landed.is_none() || !state.at_origin(places.origin()) {
        state.print(&format!("probe {label} INVALID"), None);
        return None;
    }
    landed
}

fn sleep_until(at: Instant) {
    let now = Instant::now();
    if at > now {
        std::thread::sleep(at - now);
    }
}

fn since(landed: Instant) -> u64 {
    u64::try_from(landed.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Activates at once; after 250 ms without a switch, hands the front back to the origin,
/// confirms it, and activates the target once more.
fn p1(round: usize, places: &mut Places, tag: u64) {
    let label = format!("P1 round={round}");
    if start(&label, places).is_none() {
        return;
    }
    let (origin, target) = (places.origin(), places.target());
    let started = Instant::now();
    activate(target, tag);
    let first = watch(
        &format!("probe {label} first"),
        places,
        started,
        HAND_BACK_AFTER,
        true,
    );
    if let Some(at) = first.switched_at_ms {
        println!("LEG lease-desktop probe {label} first_switched_at_ms={at:?}");
        return;
    }
    activate(origin, tag);
    let confirmed = wait_until(FRONT_PATIENCE, || front() == origin);
    let back = places.state();
    println!(
        "LEG lease-desktop probe {label} handback front_is_origin={confirmed} origin_here={:?} target_cloaked={:?}",
        back.origin_here, back.target_cloaked
    );
    let started = Instant::now();
    activate(target, tag);
    let second = watch(
        &format!("probe {label} second"),
        places,
        started,
        WATCH,
        true,
    );
    println!(
        "LEG lease-desktop probe {label} first_switched_at_ms=None handback_confirmed={confirmed} second_switched_at_ms={:?}",
        second.switched_at_ms
    );
}

/// Waits 2000 ms after the keyboard return, then activates once.
fn p2(round: usize, places: &mut Places, tag: u64) {
    let label = format!("P2 round={round}");
    let Some(landed) = start(&label, places) else {
        return;
    };
    sleep_until(landed + P2_DELAY);
    let waited = since(landed);
    let started = Instant::now();
    activate(places.target(), tag);
    let checked = watch(&format!("probe {label}"), places, started, WATCH, true);
    println!(
        "LEG lease-desktop probe {label} waited_ms={waited} switched_at_ms={:?}",
        checked.switched_at_ms
    );
}

/// One activation at 100, 250, 500 and 1000 ms after the keyboard return.
fn p3(round: usize, places: &mut Places, tag: u64) {
    for delay_ms in P3_DELAYS_MS {
        let label = format!("P3 round={round} delay_ms={delay_ms}");
        let Some(landed) = start(&label, places) else {
            continue;
        };
        sleep_until(landed + Duration::from_millis(delay_ms));
        let waited = since(landed);
        let started = Instant::now();
        activate(places.target(), tag);
        let checked = watch(&format!("probe {label}"), places, started, WATCH, true);
        println!(
            "LEG lease-desktop probe {label} waited_ms={waited} switched_at_ms={:?}",
            checked.switched_at_ms
        );
    }
}
