//! The probe set of a desktop visit: with client-area animation on, the retry decision at the
//! lease's 600 ms point and a later hand-back, a real lease entry followed by a restore under
//! animation on and off. Live diagnostics only; the row's verdict is the lease probes.

use std::time::{Duration, Instant};

use omo_computer_backend_win32::foreground::Win32Foreground;
use omo_computer_core::backend::foreground::Foreground;

use crate::desktop::{activate, front, pointer};
use crate::timeline::{return_to_origin, wait_until, Animation, Places, SAMPLE};
use crate::TAG;

const ROUNDS: usize = 3;
const RETRY_MS: u64 = 600;
const RETRY_DELAYS_MS: [u64; 5] = [0, 20, 50, 100, 200];
const RETRY_LATE_MS: [u64; 2] = [800, 1_200];
const WATCH: Duration = Duration::from_millis(1_500);
const HANDBACK_PATIENCE: Duration = Duration::from_millis(1_000);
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
        let animation = Animation::set(on);
        let read = animation.read_back(setting);
        if read == Some(on) {
            block(setting, index, on, places, started, &mut verdict);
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

/// Samples without printing until the desktop switches or `span` passes; first switch in ms.
fn switched_within(places: &mut Places, started: Instant, span: Duration) -> Option<u64> {
    loop {
        let state = places.state();
        if state.target_here == Some(true) && state.origin_here == Some(false) {
            return Some(since(started));
        }
        if started.elapsed() >= span {
            return None;
        }
        std::thread::sleep(SAMPLE);
    }
}

fn block(
    setting: &str,
    index: usize,
    on: bool,
    places: &mut Places,
    started: Instant,
    verdict: &mut Verdict,
) {
    if on {
        for round in 1..=ROUNDS {
            for d in RETRY_DELAYS_MS {
                let label = format!("setting={setting} d={d} t={RETRY_MS} round={round}");
                if !within_budget(started, &label) {
                    return;
                }
                retry_probe(setting, d, RETRY_MS, round, places);
            }
            for t in RETRY_LATE_MS {
                let label = format!("setting={setting} d=0 t={t} round={round}");
                if !within_budget(started, &label) {
                    return;
                }
                retry_probe(setting, 0, t, round, places);
            }
        }
    }
    for round in 1..=ROUNDS {
        let label = format!("lease setting={setting} round={round}");
        if !within_budget(started, &label) {
            return;
        }
        lease_probe(&label, index, places, verdict);
    }
}

/// Activates the target, reads the three comparisons of the lease's retry at `t` ms, hands the
/// front back to the origin the way the lease does, waits `d` ms, activates the target again and
/// watches for a switch.
fn retry_probe(setting: &str, d: u64, t: u64, round: usize, places: &mut Places) {
    let label = format!("setting={setting} d={d} t={t} round={round}");
    if start(&label, places).is_none() {
        return;
    }
    let pointer_before = pointer();
    let first = Instant::now();
    activate(places.target(), TAG);
    sleep_until(first + Duration::from_millis(t));
    let front_ok = front() == places.target();
    let pointer_ok = pointer() == pointer_before;
    let desktop_ok = places.state().origin_here == Some(true);

    let handback = Instant::now();
    activate(places.origin(), TAG);
    let handback_landed = wait_until(HANDBACK_PATIENCE, || front() == places.origin());
    let handback_ms = if handback_landed {
        since(handback).to_string()
    } else {
        "none".to_owned()
    };
    if d > 0 {
        std::thread::sleep(Duration::from_millis(d));
    }
    let second = Instant::now();
    activate(places.target(), TAG);
    let switched_at_ms = switched_within(places, second, WATCH)
        .map_or_else(|| "none".to_owned(), |ms| ms.to_string());
    println!(
        "LEG lease-desktop retry {label} may_retry=front:{front_ok},pointer:{pointer_ok},desktop:{desktop_ok} handback_ms={handback_ms} switched_at_ms={switched_at_ms}"
    );
}

fn lease_probe(label: &str, index: usize, places: &mut Places, verdict: &mut Verdict) {
    let (origin, target) = (places.origin(), places.target());
    if start(label, places).is_none() {
        verdict
            .failures
            .push(format!("{label}: start state never valid"));
        return;
    }
    let mut lease = Win32Foreground::default();
    lease.set_tag(TAG);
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
