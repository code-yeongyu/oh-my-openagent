//! The probe set under client-area animation on and off: three rounds of a raw activation at 0,
//! 100, 250, 350 and 500 ms after a keyboard return, and of the real lease entry at once followed
//! by a restore at once. Live diagnostics only; the row's verdict is the lease probes.

use std::time::{Duration, Instant};

use omo_computer_core::backend::foreground::Foreground;

use crate::desktop::{activate, front};
use crate::timeline::{return_to_origin, watch, Animation, Places};
use crate::{unguarded_lease, TAG};

const ROUNDS: usize = 3;
const DELAYS_MS: [u64; 5] = [0, 100, 250, 350, 500];
const WATCH: Duration = Duration::from_secs(2);
const PROBE_BUDGET: Duration = Duration::from_secs(200);
const INVALID_TRIES: usize = 3;

/// What the row's verdict is judged by: how many lease probes ran per setting, which failed, and
/// which measurement could not be taken.
pub struct Verdict {
    pub runs: [usize; 2],
    pub failures: Vec<String>,
    pub unmeasured: Vec<String>,
}

/// Runs both animation blocks now: ON then OFF, each restored by its drop guard.
pub fn run(places: &mut Places) -> Verdict {
    let started = Instant::now();
    let mut verdict = Verdict {
        runs: [0; 2],
        failures: Vec::new(),
        unmeasured: Vec::new(),
    };
    for (index, on) in [true, false].into_iter().enumerate() {
        let setting = if on { "on" } else { "off" };
        let Some(animation) = Animation::set(on) else {
            println!("UNMEASURED lease-desktop animation setting={setting} cannot be read");
            verdict
                .unmeasured
                .push(format!("animation {setting} cannot be read"));
            continue;
        };
        let read = animation.read_back(setting);
        if read == Some(on) {
            block(setting, index, places, started, &mut verdict);
        } else {
            println!(
                "UNMEASURED lease-desktop animation setting={setting} requested={on} read_back={read:?}"
            );
            verdict.unmeasured.push(format!(
                "animation {setting} requested={on} read_back={read:?}"
            ));
        }
        if !animation.restore() {
            println!(
                "UNMEASURED lease-desktop animation restore setting={setting} did not read back"
            );
            verdict
                .unmeasured
                .push(format!("animation {setting} restore did not read back"));
        }
    }
    verdict
}

/// Returns to the origin and verifies the start state, trying again when it is wrong.
fn start(label: &str, places: &mut Places) -> Option<Instant> {
    for attempt in 1..=INVALID_TRIES {
        let landed = return_to_origin(places);
        let state = places.state();
        if landed.is_some() && state.at_origin(places.origin()) {
            return landed;
        }
        state.print(&format!("probe INVALID {label} attempt={attempt}"), None);
    }
    None
}

fn within_budget(started: Instant, label: &str) -> bool {
    if started.elapsed() < PROBE_BUDGET {
        return true;
    }
    println!(
        "LEG lease-desktop probe skipped {label} reason=budget after_ms={}",
        u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
    );
    false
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

fn block(
    setting: &str,
    index: usize,
    places: &mut Places,
    started: Instant,
    verdict: &mut Verdict,
) {
    for round in 1..=ROUNDS {
        for delay_ms in DELAYS_MS {
            let label = format!("raw setting={setting} round={round} delay_ms={delay_ms}");
            if !within_budget(started, &label) {
                return;
            }
            let Some(landed) = start(&label, places) else {
                continue;
            };
            sleep_until(landed + Duration::from_millis(delay_ms));
            let waited = since(landed);
            let at = Instant::now();
            activate(places.target(), TAG);
            let checked = watch(&format!("probe {label}"), places, at, WATCH, true);
            println!(
                "LEG lease-desktop probe {label} waited_ms={waited} switched_at_ms={:?}",
                checked.switched_at_ms
            );
        }
        let label = format!("lease setting={setting} round={round}");
        if !within_budget(started, &label) {
            return;
        }
        lease_probe(&label, index, places, verdict);
    }
}

fn lease_probe(label: &str, index: usize, places: &mut Places, verdict: &mut Verdict) {
    let (origin, target) = (places.origin(), places.target());
    if start(label, places).is_none() {
        verdict
            .failures
            .push(format!("{label}: start state never valid"));
        return;
    }
    let mut lease = unguarded_lease();
    let before = match lease.origin() {
        Ok(origin) => origin,
        Err(refusal) => {
            verdict
                .failures
                .push(format!("{label}: origin {refusal:?}"));
            return;
        }
    };
    let entry = lease.attempt(&target.to_string());
    println!(
        "LEG lease-desktop entry {label} target={target} origin={origin} origin_desktop={:?} steps={:?} end={:?}",
        before.spaces,
        entry.steps,
        entry.end.as_ref().map(|visit| &visit.space)
    );
    let held = entry.end.is_ok() && front() == target && places.target_here();
    if !held {
        verdict.failures.push(format!("{label}: entry failed"));
        return;
    }
    let observed = lease.origin().expect("the visit reads");
    let restored = lease.restore_attempt(&observed, &before);
    let end = restored
        .end
        .as_ref()
        .map(|_| ())
        .map_err(|refusal| refusal.code);
    let equal = restored.end.as_ref().is_ok_and(|after| after == &before);
    println!(
        "LEG lease-desktop restore {label} steps={:?} end={end:?} read_back_equal={equal} front_is_origin={}",
        restored.steps,
        front() == origin
    );
    if equal && front() == origin {
        verdict.runs[index] += 1;
    } else {
        verdict
            .failures
            .push(format!("{label}: restore failed read_back_equal={equal}"));
    }
}
