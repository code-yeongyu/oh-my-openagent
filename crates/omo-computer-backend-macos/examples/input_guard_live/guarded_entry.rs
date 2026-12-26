//! A click while a real session enters a window under its guard: it reaches no window, the call is refused
//! and the user is back where he was.

use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use omo_computer_backend_macos::backend::open;
use omo_computer_backend_macos::foreground::seam::Desk;
use omo_computer_core::error::EngineCode;
use omo_computer_core::paths::Roots;
use omo_computer_session::Session;
use serde_json::{from_value, json};

use super::cases::{ensure, not_run, row};
use super::entry_cases::{usual_entry, Scene, ENOUGH, SAMPLE_EVERY, TRIES};
use super::post;
use super::windows::{desk, user_in_front, wall_ms};

const BACK_WITHIN_MS: f64 = 500.0;

/// Whether the user's process was in front, sampled until `done`.
fn watch_front(user: u32, done: &Receiver<()>) -> Result<Vec<(f64, bool)>, String> {
    let mut desk = desk()?;
    let mut seen = Vec::new();
    loop {
        seen.push((wall_ms(), desk.front_pid() == Some(user)));
        match done.recv_timeout(SAMPLE_EVERY) {
            Err(RecvTimeoutError::Timeout) => {}
            Ok(()) | Err(RecvTimeoutError::Disconnected) => return Ok(seen),
        }
    }
}

/// One call of a real session into the target, with a click once its guard is armed. `None` when the
/// call was over before the click.
fn guarded_try(scene: &Scene, after: Duration) -> Result<Option<Result<String, String>>, String> {
    user_in_front(&mut desk()?, scene.user)?;
    let (backend, guard) = open();
    let view = guard.view();
    let home = tempfile::tempdir().map_err(|error| error.to_string())?;
    let roots = Roots {
        state: home.path().join("state"),
        runtime: home.path().join("runtime"),
    };
    let backend = backend.with_host_consent(json!({ "stopHotkey": null }));
    let mut session = Session::for_roots(Box::new(backend), &roots);
    session.set_input_guard(Box::new(guard));
    let read = |error: serde_json::Error| error.to_string();
    session
        .open(from_value(json!({ "reportMode": "object" })).map_err(read)?)
        .map_err(|refusal| format!("{refusal:?}"))?;
    session.stop_path_start(from_value(json!({})).map_err(read)?);
    session.control_grant(from_value(json!({ "reason": "live check" })).map_err(read)?);
    let frame = session
        .capture_frame(&scene.target, true, None)
        .map_err(|refusal| format!("{refusal:?}"))?;
    let to = json!({
        "target": scene.target, "x": 20, "y": 60, "frameId": frame.frame_id, "delivery": "foreground"
    });
    let to = from_value(to).map_err(read)?;

    let (stop, done) = channel();
    let user = scene.user;
    let watcher = std::thread::spawn(move || watch_front(user, &done));
    let at = scene.at;
    let clicker = std::thread::spawn(move || {
        let give_up = Instant::now() + Duration::from_secs(5);
        while !view.is_armed() && Instant::now() < give_up {
            std::hint::spin_loop();
        }
        std::thread::sleep(after);
        let was_armed = view.is_armed();
        post::click_here(at).map(|()| (was_armed, wall_ms()))
    });
    let began = wall_ms();
    let reply = session.move_pointer(to);
    session.call_over();
    let (was_armed, clicked) = clicker.join().map_err(|_| "the clicker panicked")??;
    std::thread::sleep(Duration::from_millis(700));
    drop(stop);
    let seen = watcher.join().map_err(|_| "the watcher panicked")??;
    let held = session.holds_lease();
    session.close().map_err(|refusal| format!("{refusal:?}"))?;
    let Err(refused) = reply else {
        return Ok(None);
    };
    if !was_armed {
        return Ok(None);
    }
    let landed = scene.events.clicks(began)?;
    let behind = seen
        .iter()
        .rev()
        .find(|(at, is_front)| *at >= clicked && !is_front);
    let back_ms = behind.map_or(0.0, |(at, _)| at - clicked);
    let is_front = seen.last().is_some_and(|(_, is_front)| *is_front);
    let facts = format!(
        "{:?} back_ms={back_ms:.0} front_is_user={is_front} landed={} sent={:?}",
        refused.refusal.code,
        landed.len(),
        refused.stamps.delivered
    );
    Ok(Some(ensure(
        refused.refusal.code == EngineCode::UserIntervened
            && is_front
            && back_ms <= BACK_WITHIN_MS
            && landed.is_empty()
            && refused.stamps.delivered.is_none_or(|sent| sent.count == 0)
            && !held,
        facts,
    )))
}

pub fn click_under_guard(scene: &[&str]) -> Result<(), String> {
    let scene = Scene::read(scene)?;
    let usual = usual_entry(&scene, &mut desk()?)?;
    let mut judged = Vec::new();
    for n in 0..TRIES {
        if judged.len() == ENOUGH {
            break;
        }
        judged.extend(guarded_try(&scene, usual * n / TRIES)?);
    }
    if judged.len() < ENOUGH {
        not_run(
            "click-under-guard",
            &format!("{} of {ENOUGH} clicks met an entry", judged.len()),
        );
        return Ok(());
    }
    let is_right = judged.iter().all(Result::is_ok);
    let facts: Vec<String> = judged
        .into_iter()
        .map(|one| one.unwrap_or_else(|why| why))
        .collect();
    let result = ensure(is_right, format!("input=posted {}", facts.join("; ")));
    row("click-under-guard", &result);
    result.map(|_| ())
}
