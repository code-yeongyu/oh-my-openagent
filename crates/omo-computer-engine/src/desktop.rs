//! The self-check of the backend this machine has: opens a session over it and reads the desktop.
//! Nothing is sent.

use omo_computer_session::Session;
use serde_json::{json, Value};

use crate::rpc;

/// What is checked, and how the backend refuses a capture it says it cannot make.
pub struct Checked {
    /// The name the backend reports, which also names the checks.
    pub backend: &'static str,
    /// The name of the check of a machine that cannot capture.
    pub refusal_check: &'static str,
    pub is_refusal: fn(&Value) -> bool,
    /// Whether displays and windows are there to list even when nothing can be captured.
    pub lists_without_capture: bool,
}

fn call(session: &mut Session, method: &str, params: &Value) -> Value {
    let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    rpc::handle_line(session, request.to_string().as_bytes())
        .and_then(|reply| serde_json::from_str(&reply).ok())
        .unwrap_or(Value::Null)
}

/// Opens the session and reads the desktop. A service has no desktop to read: there, the typed
/// refusal is what is checked, under a name of its own.
pub fn read(session: &mut Session, checked: &Checked) -> Vec<(String, bool)> {
    let name = |check: &str| format!("{} {check}", checked.backend);
    let opened = call(session, "session.open", &json!({ "reportMode": "object" }));
    let capabilities = &opened["result"]["capabilities"];
    let is_backend = capabilities["backend"] == checked.backend;
    let can_capture = capabilities["capture"]["available"] == true;
    let mut results = vec![(name("session.open"), is_backend)];
    let frame = call(session, "capture", &json!({ "target": "desktop" }));
    if can_capture || checked.lists_without_capture {
        let displays = call(session, "displays", &json!({}));
        let windows = call(session, "windows", &json!({}));
        let has_display = displays["result"]
            .as_array()
            .is_some_and(|all| !all.is_empty());
        results.push((name("displays"), has_display));
        results.push((name("windows"), windows["result"].is_array()));
    }
    results.push(if can_capture {
        (name("capture"), frame.get("result").is_some())
    } else {
        let error = &frame["error"]["data"];
        (name(checked.refusal_check), (checked.is_refusal)(error))
    });
    let closed = call(session, "session.close", &json!({}));
    results.push((name("session.close"), closed.get("result").is_some()));
    results
}

#[cfg(test)]
mod tests {
    use omo_computer_core::backend::Backend;

    use super::*;

    /// A backend that refuses everything, under the name `none`.
    struct Blind;

    impl Backend for Blind {}

    fn failed(lists_without_capture: bool) -> Vec<String> {
        let checked = Checked {
            backend: "none",
            refusal_check: "capture refused",
            is_refusal: |error| error["reason"] == "displays_unsupported",
            lists_without_capture,
        };
        let results = read(&mut Session::new(Box::new(Blind)), &checked);
        let failed = results.into_iter().filter(|(_, ok)| !ok);
        failed.map(|(name, _)| name).collect()
    }

    #[test]
    fn a_desktop_that_lists_without_a_grant_is_still_checked() {
        assert_eq!(failed(true), ["none displays", "none windows"]);
        assert_eq!(failed(false), [""; 0]);
    }
}
