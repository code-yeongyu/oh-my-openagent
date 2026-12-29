//! Backend selection from the launch environment. `OMO_COMPUTER_BACKEND=fake` selects the
//! fake over `OMO_COMPUTER_FAKE_SCENARIO`; the OS backends register here in wave 3.

use std::fmt;
use std::path::Path;

use omo_computer_backend_fake::{FakeBackend, RecordingSink, SeamError};
use omo_computer_core::backend::input_guard::InputGuard;
use omo_computer_core::backend::Backend;
use omo_computer_core::env::{check_launch_env, SeamRefusal, FAKE_BACKEND};

pub const BACKEND_SEAM: &str = "OMO_COMPUTER_BACKEND";
pub const RUNTIME_DIR_SEAM: &str = "OMO_COMPUTER_RUNTIME_DIR";
pub const CONSENT_FILE_SEAM: &str = "OMO_COMPUTER_CONSENT_FILE";
pub const CONSENT_KEY_SEAM: &str = "OMO_COMPUTER_CONSENT_KEY";

/// The fake's recording sink file under the runtime directory: `fake-sink-<pid>.log`, one
/// per engine process, so a restarted engine never truncates the lines of the one before.
pub const SINK_FILE_PREFIX: &str = "fake-sink-";

#[derive(Debug)]
pub enum RouteError {
    Seam(SeamRefusal),
    NoBackend(Option<String>),
    Fake(SeamError),
    Sink(std::io::Error),
}

impl fmt::Display for RouteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Seam(SeamRefusal::UnknownSeam { name }) => write!(f, "unknown seam {name}"),
            Self::Seam(SeamRefusal::FakeOnlySeamWithRealBackend { name }) => {
                write!(
                    f,
                    "{name} is honoured only with {BACKEND_SEAM}={FAKE_BACKEND}"
                )
            }
            Self::NoBackend(value) => {
                write!(f, "no backend is registered for {BACKEND_SEAM}={value:?}")
            }
            Self::Fake(error) => error.fmt(f),
            Self::Sink(error) => write!(f, "fake sink file: {error}"),
        }
    }
}

pub fn validate(vars: &[(String, String)]) -> Result<(), RouteError> {
    check_launch_env(
        vars.iter()
            .map(|(name, value)| (name.as_str(), value.as_str())),
    )
    .map(|_| ())
    .map_err(RouteError::Seam)
}

/// A registered backend, with the input guard its session needs for a foreground lease.
pub struct Registered {
    pub backend: Box<dyn Backend>,
    pub guard: Option<Box<dyn InputGuard>>,
}

impl Registered {
    fn unguarded(backend: impl Backend + 'static) -> Self {
        Self {
            backend: Box::new(backend),
            guard: None,
        }
    }
}

/// The backend the launch environment selects.
///
/// # Errors
/// A seam is refused, no backend is registered for the value, or the fake cannot be built.
pub fn backend(vars: &[(String, String)]) -> Result<Registered, RouteError> {
    validate(vars)?;
    let lookup = |name: &str| {
        vars.iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    };
    match lookup(BACKEND_SEAM) {
        Some(value) if value == FAKE_BACKEND => {
            let sink = match lookup(RUNTIME_DIR_SEAM) {
                Some(dir) => RecordingSink::with_file(
                    &Path::new(&dir).join(format!("{SINK_FILE_PREFIX}{}.log", std::process::id())),
                )
                .map_err(RouteError::Sink)?,
                None => RecordingSink::default(),
            };
            let fake = FakeBackend::from_seams(lookup, sink).map_err(RouteError::Fake)?;
            Ok(Registered::unguarded(fake))
        }
        // Row 47: the X11 backend on Linux, over the display `DISPLAY` names.
        #[cfg(target_os = "linux")]
        Some(value) if value == omo_computer_backend_x11::X11_BACKEND => Ok(Registered::unguarded(
            omo_computer_backend_x11::X11Backend::from_env(
                lookup("DISPLAY").as_deref(),
                lookup("GDK_SCALE").as_deref(),
                lookup("DBUS_SESSION_BUS_ADDRESS").as_deref(),
            ),
        )),
        #[cfg(target_os = "macos")]
        Some(value) if value == omo_computer_backend_macos::backend::MACOS_BACKEND => {
            let (backend, guard) = omo_computer_backend_macos::backend::open();
            Ok(Registered {
                backend: Box::new(backend),
                guard: Some(Box::new(guard)),
            })
        }
        // The Wayland backend, over the compositor and the session bus of the same desktop session.
        #[cfg(target_os = "linux")]
        Some(value) if value == omo_computer_backend_wayland::WAYLAND_BACKEND => Ok(
            Registered::unguarded(omo_computer_backend_wayland::WaylandBackend::from_env(
                lookup("WAYLAND_DISPLAY").as_deref(),
                lookup("XDG_RUNTIME_DIR").as_deref(),
                lookup("DBUS_SESSION_BUS_ADDRESS").as_deref(),
            )),
        ),
        other => Err(RouteError::NoBackend(other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect()
    }

    #[test]
    fn fake_is_selected_and_other_values_refuse() {
        assert!(backend(&vars(&[(BACKEND_SEAM, "fake")])).is_ok());
        assert!(matches!(
            backend(&vars(&[])),
            Err(RouteError::NoBackend(None))
        ));
        assert!(matches!(
            backend(&vars(&[("OMO_COMPUTER_FAKE_STOP_PATH", "live")])),
            Err(RouteError::Seam(_))
        ));
        assert!(matches!(
            backend(&vars(&[
                (BACKEND_SEAM, "fake"),
                ("OMO_COMPUTER_FAKE_STOP_PATH", "loud")
            ])),
            Err(RouteError::Fake(_))
        ));
    }

    /// The Windows backend is assembled, and no host can ask for it yet.
    #[test]
    fn win32_is_not_registered() {
        let win32 = omo_computer_backend_win32::backend::WIN32_BACKEND;
        assert!(matches!(
            backend(&vars(&[(BACKEND_SEAM, win32)])),
            Err(RouteError::NoBackend(Some(value))) if value == win32
        ));
    }

    /// Only a Mac offers it, and there its session always gets the guard.
    #[test]
    fn macos_is_registered_with_its_guard_on_a_mac_and_nowhere_else() {
        let macos = omo_computer_backend_macos::backend::MACOS_BACKEND;
        let route = backend(&vars(&[(BACKEND_SEAM, macos)]));
        if cfg!(target_os = "macos") {
            let route = route.expect("registered");
            assert!(route.guard.is_some());
            assert_eq!(route.backend.capabilities().backend, macos);
        } else {
            assert!(matches!(route, Err(RouteError::NoBackend(Some(value))) if value == macos));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn wayland_is_selected_on_linux() {
        let mut wayland = backend(&vars(&[(BACKEND_SEAM, "wayland")])).expect("wayland backend");
        assert_eq!(wayland.backend.capabilities().backend, "wayland");
        assert_eq!(
            wayland.backend.displays().unwrap_err().reason,
            Some(omo_computer_core::error::Reason::NoDisplayServer)
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn x11_is_selected_on_linux_and_unset_stays_no_backend() {
        let mut x11 = backend(&vars(&[(BACKEND_SEAM, "x11")]))
            .expect("x11 backend")
            .backend;
        assert_eq!(
            x11.displays().unwrap_err(),
            omo_computer_core::backend::Refusal::new(
                omo_computer_core::error::EngineCode::Internal,
                omo_computer_core::error::Reason::NoDisplayServer,
            )
        );
        assert!(matches!(
            backend(&vars(&[])),
            Err(RouteError::NoBackend(None))
        ));
    }
}
