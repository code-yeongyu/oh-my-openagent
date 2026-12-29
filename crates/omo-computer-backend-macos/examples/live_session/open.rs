//! A live Mac session with a temporary home and the example's own consent view.

use omo_computer_backend_macos::{backend, guard::GuardView};
use omo_computer_core::paths::Roots;
use omo_computer_session::Session;
use serde_json::{from_value, json};
use tempfile::TempDir;

pub fn session() -> Result<(TempDir, Session, GuardView), Box<dyn std::error::Error>> {
    let (backend, guard) = backend::open();
    let view = guard.view();
    let home = tempfile::tempdir()?;
    let roots = Roots {
        state: home.path().join("state"),
        runtime: home.path().join("runtime"),
    };
    let backend = backend.with_host_consent(json!({ "stopHotkey": null }));
    let mut session = Session::for_roots(Box::new(backend), &roots);
    session.set_input_guard(Box::new(guard));
    let settings = json!({ "allowHostRelayOnlyStop": true, "reportMode": "object" });
    session
        .open(from_value(settings)?)
        .map_err(|refusal| format!("{refusal:?}"))?;
    session.stop_path_start(from_value(json!({}))?);
    session.stop_path_heartbeat();
    Ok((home, session, view))
}
