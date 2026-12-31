//! Keep the windows and the helper alive through the last desktop read. The kit compares
//! these snapshots with the window events and the helper's per-display layer log.

use std::time::{Duration, Instant};

use omo_computer_backend_macos::capture::{os::Os, seam::CaptureOs};
use omo_computer_backend_macos::foreground::seam::Desk;
use omo_computer_core::backend::foreground::Foreground;
use serde_json::{from_value, json, Value};

use super::cases::{ask, not_run, row, ESCAPE};
use super::{entry_cases, lease, live, post, windows};

const CASE: &str = "displays";
const WAIT: Duration = Duration::from_secs(8);

fn now() -> f64 {
    Duration::from_nanos(post::now_ns()).as_secs_f64() * 1000.0
}

fn snapshot(target: &str, user: &str) -> Result<Value, String> {
    let mut desk = windows::desk()?;
    let origin = entry_cases::lease()?
        .origin()
        .map_err(|e| format!("{e:?}"))?;
    let key = origin
        .key_pid
        .and_then(|pid| desk.key_window(pid, Duration::from_millis(50)));
    let windows = desk.windows().ok_or("no window list")?;
    let displays = Os::default().displays().map_err(|e| format!("{e:?}"))?;
    let screen = |id: &str| {
        let w = windows
            .iter()
            .find(|w| w.on_screen && w.number.to_string() == id)?;
        let r = &w.bounds;
        displays
            .iter()
            .find(|d| {
                let b = &d.bounds;
                r.x >= b.x
                    && r.y >= b.y
                    && r.x + r.width <= b.x + b.width
                    && r.y + r.height <= b.y + b.height
            })
            .map(|d| d.id)
    };
    Ok(json!({
        "front": origin.front_window, "key": key.map(|n| n.to_string()), "spaces": origin.spaces,
        "target": screen(target), "user": screen(user), "at": now()
    }))
}

fn check(by: &str, target: &str, user: &str) -> Result<Value, String> {
    let (_home, mut session, _) = live::session().map_err(|e| e.to_string())?;
    let to = live::entry(&mut session, target, 100, 140)?;
    let before = snapshot(target, user)?;
    if before["front"] != user || before["key"] != user {
        return Err(format!(
            "the user did not start with the keyboard: {before}"
        ));
    }
    session.move_pointer(to).map_err(|e| format!("{e:?}"))?;
    let text = from_value(json!({"target":"desktop","text":"aaa"})).map_err(|e| e.to_string())?;
    session.type_text(text).map_err(|e| format!("{e:?}"))?;
    session.call_over();
    let during = snapshot(target, user)?;
    if !session.holds_lease() {
        return Err("lease lost before Escape".into());
    }
    let start = now();
    let sent = if by == "person" {
        ask("Press Escape once now on the physical keyboard.", WAIT);
        None
    } else {
        Some(post::key(ESCAPE, 0)?)
    };
    let over = lease::wait_for_end(&mut session, Instant::now() + WAIT)? && !session.holds_lease();
    let at = match sent {
        Some(ns) => Duration::from_nanos(ns).as_secs_f64() * 1000.0,
        None => {
            let pressed = now() - post::hardware_age_ms(post::KEY_DOWN);
            if !(start..=start + WAIT.as_secs_f64() * 1000.0).contains(&pressed) {
                return Err("no physical key in time".into());
            }
            pressed
        }
    };
    let after = snapshot(target, user)?;
    let escaped = live::escaped(&mut session);
    let returned = session.desktop_returned().is_ok();
    session.close().map_err(|e| format!("{e:?}"))?;
    if by == "person" && !escaped && over {
        return Err("could not confirm a physical Escape".into());
    }
    Ok(json!({
        "before": before, "during": during, "after": after, "escape": at,
        "over": over, "escaped": escaped, "returned": returned, "pid": std::process::id()
    }))
}

pub fn run(by: &str, target: &str, user: &str) -> Result<(), String> {
    match check(by, target, user) {
        Ok(facts) => {
            row(CASE, &Ok(facts.to_string()));
        }
        Err(why) => not_run(CASE, &why),
    }
    Ok(())
}
