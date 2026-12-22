//! The engine's Windows route: a session over the assembled Windows backend, with its input guard.
//! Only `--selftest` takes it. `OMO_COMPUTER_BACKEND` does not name it yet, so no host can.
//!
//! The checks read the desktop and send nothing (`desktop`).

use omo_computer_backend_win32::arch::Architecture;
use omo_computer_backend_win32::backend::WIN32_BACKEND;
#[cfg(windows)]
use omo_computer_session::Session;

#[cfg(windows)]
use crate::desktop;
use crate::desktop::Checked;

/// The checks of this machine.
#[cfg(windows)]
pub fn checks() -> Vec<(String, bool)> {
    let (backend, guard) = omo_computer_backend_win32::backend::open();
    let mut session = Session::new(Box::new(backend));
    session.set_input_guard(Box::new(guard));
    let mut results = vec![architecture(&omo_computer_backend_win32::arch::read())];
    results.extend(desktop::read(&mut session, &DESKTOP));
    results
}

/// Fails for a build that Windows emulates.
fn architecture(found: &Architecture) -> (String, bool) {
    let machine = found.machine.unwrap_or("an unknown machine");
    let name = format!("architecture {} on {machine}", found.built);
    (name, found.is_native())
}

/// A service has no desktop to read: there, the typed refusal is what is checked, under a name of its
/// own.
const DESKTOP: Checked = Checked {
    backend: WIN32_BACKEND,
    refusal_check: "capture refused without a desktop",
    is_refusal: |error| error["reason"] == "not_interactive",
    lists_without_capture: false,
};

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

    use omo_computer_session::Session;

    use super::*;
    use crate::desktop::read;

    const SCENARIO: &str = r#"{"displays":[{"id":"1","name":"Display","x":0,"y":0,"width":64,"height":48,"scale":1.0,"pixelX":0,"pixelY":0,"pixelWidth":64,"pixelHeight":48,"isPrimary":true}]}"#;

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
        read(
            &mut Session::new(Box::new(Named { fake, is_service })),
            &DESKTOP,
        )
    }

    fn failed(results: &[(String, bool)]) -> Vec<&str> {
        let failed = results.iter().filter(|(_, ok)| !ok);
        failed.map(|(name, _)| name.as_str()).collect()
    }

    #[test]
    fn a_desktop_is_read_whole_and_a_missing_display_fails() {
        let read = results(SCENARIO, false);
        assert_eq!(failed(&read), [""; 0], "{read:?}");
        assert!(read.iter().any(|(name, _)| name == "win32 capture"));
        let blind = results("{}", false);
        assert!(failed(&blind).contains(&"win32 displays"), "{blind:?}");
    }

    #[test]
    fn a_service_passes_by_its_refusal_and_never_as_a_capture() {
        let read = results(SCENARIO, true);
        assert_eq!(failed(&read), [""; 0], "{read:?}");
        assert!(read.iter().all(|(name, _)| name != "win32 capture"));
    }

    #[test]
    fn another_backend_does_not_pass_for_the_windows_one() {
        let fake = FakeBackend::from_json(SCENARIO).expect("scenario");
        let read = read(&mut Session::new(Box::new(fake)), &DESKTOP);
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
