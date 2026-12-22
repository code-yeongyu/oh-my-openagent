//! The engine's Windows route: a session over the assembled Windows backend, with its input guard.
//! Only `--selftest` takes it. `OMO_COMPUTER_BACKEND` does not name it yet, so no host can.
//!
//! The checks read the desktop and send nothing.

use omo_computer_backend_win32::arch::Architecture;
use omo_computer_backend_win32::backend::WIN32_BACKEND;
use omo_computer_session::Session;
use serde_json::{json, Value};

use crate::rpc;

/// The checks of this machine.
#[cfg(windows)]
pub fn checks() -> Vec<(String, bool)> {
    let (backend, guard) = omo_computer_backend_win32::backend::open();
    let mut session = Session::new(Box::new(backend));
    session.set_input_guard(Box::new(guard));
    let mut results = vec![architecture(&omo_computer_backend_win32::arch::read())];
    results.extend(desktop(&mut session));
    results
}

/// Fails for a build that Windows emulates.
fn architecture(found: &Architecture) -> (String, bool) {
    let machine = found.machine.unwrap_or("an unknown machine");
    let name = format!("architecture {} on {machine}", found.built);
    (name, found.is_native())
}

fn call(session: &mut Session, method: &str, params: &Value) -> Value {
    let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    rpc::handle_line(session, request.to_string().as_bytes())
        .and_then(|reply| serde_json::from_str(&reply).ok())
        .unwrap_or(Value::Null)
}

/// Opens the session and reads the desktop. A service has no desktop to read: there, the typed
/// refusal is what is checked, under a name of its own.
fn desktop(session: &mut Session) -> Vec<(String, bool)> {
    let opened = call(session, "session.open", &json!({ "reportMode": "object" }));
    let capabilities = &opened["result"]["capabilities"];
    let is_win32 = capabilities["backend"] == WIN32_BACKEND;
    let is_interactive = capabilities["capture"]["available"] == true;
    let mut results = vec![("win32 session.open".to_owned(), is_win32)];
    let frame = call(session, "capture", &json!({ "target": "desktop" }));
    if is_interactive {
        let displays = call(session, "displays", &json!({}));
        let windows = call(session, "windows", &json!({}));
        let has_display = displays["result"]
            .as_array()
            .is_some_and(|all| !all.is_empty());
        results.push(("win32 displays".to_owned(), has_display));
        results.push(("win32 windows".to_owned(), windows["result"].is_array()));
        results.push(("win32 capture".to_owned(), frame.get("result").is_some()));
    } else {
        let is_refused = frame["error"]["data"]["reason"] == "not_interactive";
        results.push((
            "win32 capture refused without a desktop".to_owned(),
            is_refused,
        ));
    }
    let closed = call(session, "session.close", &json!({}));
    results.push((
        "win32 session.close".to_owned(),
        closed.get("result").is_some(),
    ));
    results
}

#[cfg(test)]
mod tests {
    use omo_computer_backend_fake::{FakeBackend, FakeScenario};
    use omo_computer_core::backend::{
        refusing_capabilities, Backend, BackendResult, CaptureOptions, FrameBytes, Refusal, Target,
        WindowFilter, WindowList,
    };
    use omo_computer_core::capabilities::Capabilities;
    use omo_computer_core::error::{EngineCode, Reason};
    use omo_computer_core::results::DisplayInfo;

    use super::*;

    const DESKTOP: &str = r#"{"displays":[{"id":"1","name":"Display","x":0,"y":0,"width":64,"height":48,"scale":1.0,"pixelX":0,"pixelY":0,"pixelWidth":64,"pixelHeight":48,"isPrimary":true}]}"#;

    /// The fake under the Windows backend's name, with or without a desktop.
    struct Named {
        fake: FakeBackend,
        is_service: bool,
    }

    impl Backend for Named {
        fn capabilities(&self) -> Capabilities {
            let capabilities = if self.is_service {
                refusing_capabilities()
            } else {
                self.fake.capabilities()
            };
            Capabilities {
                backend: WIN32_BACKEND.to_owned(),
                ..capabilities
            }
        }

        fn displays(&mut self) -> BackendResult<Vec<DisplayInfo>> {
            self.fake.displays()
        }

        fn windows(&mut self, filter: &WindowFilter) -> BackendResult<WindowList> {
            self.fake.windows(filter)
        }

        fn capture(
            &mut self,
            target: &Target,
            options: &CaptureOptions,
        ) -> BackendResult<FrameBytes> {
            if self.is_service {
                return Err(Refusal::new(
                    EngineCode::PermissionDenied,
                    Reason::NotInteractive,
                ));
            }
            self.fake.capture(target, options)
        }
    }

    fn results(scenario: &str, is_service: bool) -> Vec<(String, bool)> {
        let scenario = FakeScenario::from_json(scenario)
            .expect("scenario")
            .to_owned();
        let fake = FakeBackend::with_parts(
            scenario,
            omo_computer_backend_fake::FakeClock::default(),
            omo_computer_backend_fake::RecordingSink::default(),
        );
        desktop(&mut Session::new(Box::new(Named { fake, is_service })))
    }

    fn failed(results: &[(String, bool)]) -> Vec<&str> {
        let failed = results.iter().filter(|(_, ok)| !ok);
        failed.map(|(name, _)| name.as_str()).collect()
    }

    #[test]
    fn a_desktop_is_read_whole_and_a_missing_display_fails() {
        let read = results(DESKTOP, false);
        assert_eq!(failed(&read), [""; 0], "{read:?}");
        assert!(read.iter().any(|(name, _)| name == "win32 capture"));
        let blind = results("{}", false);
        assert!(failed(&blind).contains(&"win32 displays"), "{blind:?}");
    }

    #[test]
    fn a_service_passes_by_its_refusal_and_never_as_a_capture() {
        let read = results(DESKTOP, true);
        assert_eq!(failed(&read), [""; 0], "{read:?}");
        assert!(read.iter().all(|(name, _)| name != "win32 capture"));
    }

    #[test]
    fn another_backend_does_not_pass_for_the_windows_one() {
        let fake = FakeBackend::from_json(DESKTOP).expect("scenario");
        let read = desktop(&mut Session::new(Box::new(fake)));
        assert_eq!(failed(&read), ["win32 session.open"]);
    }

    #[test]
    fn an_emulated_build_fails_the_architecture_check_and_names_both() {
        let emulated = Architecture {
            built: "x86_64",
            machine: Some("aarch64"),
        };
        assert_eq!(
            architecture(&emulated),
            ("architecture x86_64 on aarch64".to_owned(), false)
        );
        let native = Architecture {
            machine: Some("x86_64"),
            ..emulated
        };
        assert!(architecture(&native).1);
    }
}
