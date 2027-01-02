//! The live backend of this login session.

use std::ffi::CStr;
use std::time::{Duration, Instant};

use omo_computer_core::backend::{unknown_session_state, Backend, BackendClock, PermissionProbe};
use omo_computer_core::intervention::TAKEOVER_WINDOW_MS;
use omo_computer_core::results::{Diagnosis, PermissionState};
use omo_computer_core::session_state::{SessionState, Tristate, UserActive};

use super::host::Host;
use super::{Desktop, MacBackend, Pieces};
use crate::apps::seam::Desk;
use crate::capture::os::cf::{self, cf_string, CfRef, Owned};
use crate::capture::os::{self as capture, process};
use crate::capture::Capturer;
use crate::foreground::os::MacDesk;
use crate::foreground::SpaceVisits;
use crate::guard::os::WindowServer;
use crate::guard::seam::TapServer;
use crate::guard::MacInputGuard;
use crate::hid::os::Stream;
use crate::hid::ForegroundInput;
use crate::keys::os::process::Processes;
use crate::keys::os::{user_idle_ms, Desk as KeyDesk};
use crate::keys::KeyRoute;
use crate::permissions::MacosPermissions;
use crate::pointer::BackgroundPointer;
use crate::presence::Helper;
use crate::signature::{self, Signature};
use crate::{ax, pointer};

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGSessionCopyCurrentDictionary() -> CfRef;
    fn CGPreflightPostEventAccess() -> bool;
    fn CGMainDisplayID() -> u32;
    fn CGDisplayIsAsleep(display: u32) -> bool;
}

/// This Mac.
pub struct Live;

impl Desktop for Live {
    type Capture = capture::Os;
    type Ax = ax::os::Server;
    type Pointer = pointer::os::Os;
    type Keys = KeyDesk;
    type Front = Stream;
    type Desk = MacDesk;
    type Overlay = Helper;
    type Host = Mac;
    type Taps = WindowServer;

    fn on_apps<T>(ax: &mut Self::Ax, work: impl FnOnce(&mut dyn Desk) -> T) -> Option<T> {
        crate::apps::os::MacDesk::over(ax).map(|mut desk| work(&mut desk))
    }
}

/// The backend, and the guard to install in the session that serves it. Call at engine startup: the
/// Screen Recording grant is compared with what it was then.
#[must_use]
pub fn open() -> (MacBackend<Live>, MacInputGuard<WindowServer>) {
    let guard = MacInputGuard::open();
    let view = guard.view();
    let pieces = Pieces {
        capture: Capturer::<capture::Os>::open(view.clone()),
        ax: ax::os::Server::open(view.clone()),
        pointer: BackgroundPointer::open(view.clone()),
        keys: KeyDesk::open(view.clone()).map(KeyRoute::new),
        front: Stream::open().map(ForegroundInput::new),
        desk: MacDesk::open(view.clone()),
        visits: SpaceVisits::on(major_version()),
        overlay: Helper { guard: view },
        host: Mac {
            start: Instant::now(),
            permissions: MacosPermissions::at_process_launch(),
            processes: Processes::probe(),
        },
    };
    (MacBackend::assemble(pieces, &guard), guard)
}

pub struct Mac {
    start: Instant,
    permissions: MacosPermissions,
    processes: Option<Processes>,
}

/// The major version of this macOS; `None` when the kernel does not say.
fn major_version() -> Option<u32> {
    let mut buffer = [0u8; 32];
    let mut length = buffer.len();
    // SAFETY: a constant name, and a buffer of `length` bytes the call fills and measures.
    let status = unsafe {
        libc::sysctlbyname(
            c"kern.osproductversion".as_ptr(),
            buffer.as_mut_ptr().cast(),
            &raw mut length,
            std::ptr::null_mut(),
            0,
        )
    };
    if status != 0 {
        return None;
    }
    let version = CStr::from_bytes_until_nul(&buffer).ok()?.to_str().ok()?;
    version.split('.').next()?.parse().ok()
}

const fn state(granted: bool) -> PermissionState {
    if granted {
        PermissionState::Granted
    } else {
        PermissionState::Denied
    }
}

impl BackendClock for Mac {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.start.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn wait_ms(&self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

impl Host for Mac {
    fn permissions(&self) -> PermissionProbe {
        PermissionProbe {
            // SAFETY: a documented preflight that never prompts.
            input: state(unsafe { CGPreflightPostEventAccess() }),
            accessibility: state(WindowServer.is_trusted()),
            ..self.permissions.probe_permissions()
        }
    }

    fn diagnose(&self) -> Diagnosis {
        self.permissions.diagnose()
    }

    fn has_capture_helper(&self) -> bool {
        capture::helper_path().is_some_and(|path| path.is_file())
    }

    fn has_presence_helper(&self) -> bool {
        crate::presence::path().is_some_and(|path| path.is_file())
    }

    fn front_pid(&self) -> Option<u32> {
        self.processes.as_ref()?.front()
    }

    fn user_idle_ms(&self) -> u64 {
        user_idle_ms()
    }

    fn process_start(&self, pid: u32) -> Option<u64> {
        process::start(pid)
    }

    fn executable_path(&self, pid: u32) -> Option<String> {
        process::path(pid)?.into_os_string().into_string().ok()
    }

    fn signature(&self, pid: u32) -> Signature {
        signature::os::of(pid)
    }

    fn session_state(&self) -> SessionState {
        let idle = user_idle_ms();
        // SAFETY: plain call; +1 dictionary, or null outside a login session.
        let session = Owned::new(unsafe { CGSessionCopyCurrentDictionary() });
        let unknown = unknown_session_state();
        let is_set = |name: &CStr| {
            let key = cf_string(name)?;
            Some(cf::boolean(cf::get(session.as_ref()?.get(), key.get())))
        };
        let known = |read: Option<bool>| read.map_or(unknown.screen_locked, Tristate::Known);
        SessionState {
            // macOS leaves the key out while the screen is not locked.
            screen_locked: known(is_set(c"CGSSessionScreenIsLocked")),
            session_active: known(is_set(c"kCGSSessionOnConsoleKey")),
            // SAFETY: plain reads.
            display_asleep: Tristate::Known(unsafe { CGDisplayIsAsleep(CGMainDisplayID()) }),
            secure_input_active: Tristate::Known(WindowServer.hides_keys()),
            user_active: UserActive {
                active: Tristate::Known(idle < TAKEOVER_WINDOW_MS),
                last_input_age_ms: Some(idle),
            },
            sampled_at: self.now_ms(),
            ..unknown.clone()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn this_mac_names_its_version_and_opens_every_route() {
        assert!(major_version().is_some_and(|major| major >= 15));
        let (backend, _guard) = open();
        let present = backend.inputs.present();
        assert!(present.pointer && present.keys && present.front);
        assert!(backend.lease.is_some(), "the foreground symbols resolve");
    }
}
