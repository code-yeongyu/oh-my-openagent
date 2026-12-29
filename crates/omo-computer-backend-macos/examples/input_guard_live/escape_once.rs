//! One Escape under a live foreground lease. The fixture already has the keyboard, so the
//! lease needs no capture or pointer move. A posted rehearsal can never certify a keyboard.

use std::time::{Duration, Instant};

use omo_computer_backend_macos::foreground::seam::Desk;
use omo_computer_core::error::Reason;
use omo_computer_session::reservation::AFTER_REPORT_MS;
use omo_computer_session::telemetry::{LeaseEndReason, Observation};
use serde_json::{from_value, json};

use super::app::App;
use super::cases::{ask, not_run, received, row, ESCAPE};
use super::{lease, live, post, windows};

enum Outcome {
    Pass(String),
    NotRun(String),
}

pub fn run(case: &str, fixture: &str, seconds: &str) -> Result<(), String> {
    let seconds = seconds
        .parse::<u64>()
        .ok()
        .filter(|s| (1..=20).contains(s))
        .ok_or("seconds must be between 1 and 20")?;
    let limit = Duration::from_secs(seconds).min(Duration::from_millis(AFTER_REPORT_MS));
    let posted = case == "escape-once-posted";
    match check(fixture, limit, posted) {
        Ok(Outcome::NotRun(why)) => not_run(case, &why),
        Ok(Outcome::Pass(facts)) => {
            row(case, &Ok(facts));
        }
        Err(why) => {
            row(case, &Err(why));
            return Err(format!("{case} failed"));
        }
    }
    Ok(())
}

fn check(fixture: &str, limit: Duration, posted: bool) -> Result<Outcome, String> {
    let app = App::start(fixture, None)?;
    let mut desk = windows::desk()?;
    let mut in_front = || {
        (desk.front_pid() == Some(app.pid()))
            .then_some(())
            .ok_or("the fixture lost the keyboard")
    };
    let (_home, mut session, _) = live::session().map_err(|e| e.to_string())?;
    let grant = from_value(json!({"reason": "one Escape"})).map_err(|e| e.to_string())?;
    session.control_grant(grant);
    in_front()?;
    session.control_acquire().map_err(|e| format!("{e:?}"))?;
    let began = Instant::now();
    in_front()?;
    let sent = if posted {
        Some(post::key(ESCAPE, 0)?)
    } else {
        ask("press Escape once on the built-in keyboard", limit);
        None
    };

    let ended = lease::wait_for_end(&mut session, began + limit)?;
    let now = post::now_ns();
    let elapsed_ms = began.elapsed().as_secs_f64() * 1_000.0;
    let age = post::hardware_age_ms(post::KEY_DOWN);
    let hardware = (0.0..elapsed_ms).contains(&age);
    if !ended {
        session.control_release();
    }
    let reason = session
        .drain_telemetry()
        .into_iter()
        .find_map(|event| match event {
            Observation::LeaseEnd { reason } => Some(reason),
            _ => None,
        });
    // An idle lease would still have a valid grant. Only probe a stop the engine recorded.
    let escaped = reason == Some(LeaseEndReason::Escaped);
    let stopped = ended
        && escaped
        && session
            .control_acquire()
            .is_err_and(|e| e.refusal.reason == Some(Reason::UserStopped));
    session.control_release();

    let idle = matches!(
        reason,
        Some(LeaseEndReason::Idle | LeaseEndReason::Released)
    );
    let input = if hardware {
        "hardware"
    } else if posted || escaped {
        "posted"
    } else {
        "none"
    };
    // Measure from the press as in end_by. An unrequested posted key has no hardware timestamp.
    let delay = match sent {
        Some(at) => format!("{:.1}", lease::ms(at, now)),
        None if hardware => format!("{age:.1}"),
        None => "unknown".into(),
    };
    let facts = format!("input={input} ended_after_ms={delay} stopped={stopped}");
    let got = in_front()
        .map_err(String::from)
        .and_then(|()| received(&app, 0))
        .map_err(|error| format!("{facts} escape_reached_app=unknown input_back=false {error}"))?;
    let reached = got.contains(&format!("key {ESCAPE}"));
    let facts = format!("{facts} escape_reached_app={reached} input_back=true");
    if !posted && !hardware && idle && !reached {
        return Ok(Outcome::NotRun(format!(
            "{facts} no key press before the lease ended"
        )));
    }
    if !stopped || reached {
        return Err(format!("{facts} lease_end={reason:?}"));
    }
    if posted && hardware {
        return Err(format!("{facts} expected posted input only"));
    }
    if !hardware {
        return Ok(Outcome::NotRun(format!(
            "{facts} posted Escape cannot verify a hardware press"
        )));
    }
    if elapsed_ms - age > limit.as_secs_f64() * 1_000.0 {
        return Ok(Outcome::NotRun(format!(
            "{facts} key pressed after the limit"
        )));
    }
    Ok(Outcome::Pass(facts))
}
