//! A real session's lease under the real guard. The desktop behind it is the fake one, so that only
//! the guard is measured; `live_session lease` runs the same over the live backend.

use std::sync::mpsc::{channel, RecvTimeoutError};
use std::time::{Duration, Instant};

use omo_computer_backend_fake::{FakeBackend, FakeScenario, StopPathScript};
use omo_computer_backend_macos::guard::MacInputGuard;
use omo_computer_session::Session;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::post::{self, now_ns};

const GIVES_UP: Duration = Duration::from_secs(10);

/// How a lease ended after one key.
pub struct Ended {
    pub after_ms: f64,
    /// Whether the lease can be taken again once the user approves again. Without that it never can.
    pub may_retake: bool,
}

fn params<T: DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|error| error.to_string())
}

/// A session with a grant, a live stop path and the real guard, before it takes a lease.
pub fn session(hold: bool) -> Result<Session, String> {
    let scenario = json!({"consent": {"foregroundInputLock": hold, "stopHotkey": null}});
    let scenario = FakeScenario::from_value(&scenario).map_err(|error| format!("{error:?}"))?;
    let backend = FakeBackend::new(scenario).with_stop_path(StopPathScript::Live);
    let mut session = Session::new(Box::new(backend));
    session.set_input_guard(Box::new(MacInputGuard::open()));
    session
        .open(params(json!({}))?)
        .map_err(|refusal| format!("{refusal:?}"))?;
    session.stop_path_start(params(json!({}))?);
    session.control_grant(params(json!({"reason": "hosted acceptance"}))?);
    Ok(session)
}

/// Takes a lease, has a second process press `keycode` and waits as the engine's loop does.
pub fn end_by(keycode: u16, hold: bool) -> Result<Ended, String> {
    let mut session = session(hold)?;
    session
        .control_acquire()
        .map_err(|refused| format!("{refused:?}"))?;

    let poster = std::thread::spawn(move || post::key(keycode, 0));
    if !wait_for_end(&mut session, Instant::now() + GIVES_UP)? {
        return Err("the lease outlived the key".into());
    }
    let ended = now_ns();
    let posted = poster.join().map_err(|_| "the poster panicked")??;
    if ended < posted {
        return Err("the lease ended before the key".into());
    }
    if session.control_acquire().is_ok() {
        return Err("the lease was taken back without a new approval".into());
    }
    session.control_grant(params(json!({"reason": "hosted acceptance, again"}))?);
    let may_retake = session.control_acquire().is_ok();
    session.control_release();
    Ok(Ended {
        after_ms: ms(posted, ended),
        may_retake,
    })
}

/// False if the caller must release a lease that is still running.
pub fn wait_for_end(session: &mut Session, give_up: Instant) -> Result<bool, String> {
    // The engine's loop waits on an inbox; no request comes in, so only the lease's own wake ends
    // a wait.
    let (_requests, inbox) = channel::<()>();
    while let Some(wait) = session.expire_idle_lease() {
        let Some(left) = give_up.checked_duration_since(Instant::now()) else {
            return Ok(false);
        };
        match inbox.recv_timeout(wait.min(left)) {
            Err(RecvTimeoutError::Timeout) => {}
            Ok(()) | Err(RecvTimeoutError::Disconnected) => return Err("no request".into()),
        }
    }
    Ok(true)
}

pub fn ms(from: u64, to: u64) -> f64 {
    Duration::from_nanos(to.saturating_sub(from)).as_secs_f64() * 1_000.0
}
