//! Processes as the window server and the kernel name them.

use std::os::unix::fs::MetadataExt;
use std::path::Path;

use crate::apps::seam::Bundle;
use crate::ax::os::process_query;
use crate::capture::os::{process, symbols};

/// `kCPSNoWindows`: the application comes forward and its windows stay where they are.
const NO_WINDOWS: u32 = 0x400;
/// macOS runs a downloaded application from a read-only copy below this directory.
const TRANSLOCATED: &str = "/AppTranslocation/";

/// A `ProcessSerialNumber`.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Serial {
    high: u32,
    low: u32,
}

type FrontProcess = unsafe extern "C" fn(*mut Serial) -> i32;
type SetFrontProcess = unsafe extern "C" fn(*const Serial, u32, u32) -> i32;
type SerialOfPid = unsafe extern "C" fn(i32, *mut Serial) -> i32;
type PidOfSerial = unsafe extern "C" fn(*const Serial, *mut i32) -> i32;

pub struct Processes {
    front: FrontProcess,
    set_front: SetFrontProcess,
    serial_of: SerialOfPid,
    pid_of: PidOfSerial,
}

impl Processes {
    pub fn probe() -> Option<Self> {
        Some(Self {
            front: symbols::lookup(c"_SLPSGetFrontProcess")?,
            set_front: symbols::lookup(c"_SLPSSetFrontProcessWithOptions")?,
            serial_of: symbols::lookup(c"GetProcessForPID")?,
            pid_of: symbols::lookup(c"GetProcessPID")?,
        })
    }

    /// The front process from the window server. AppKit's answer needs a run loop to change.
    pub fn front(&self) -> Option<u32> {
        let mut serial = Serial::default();
        let mut pid = 0i32;
        // SAFETY: the resolved symbols have these signatures; both outputs are writable.
        let is_read = unsafe {
            (self.front)(&raw mut serial) == 0
                && (self.pid_of)(&raw const serial, &raw mut pid) == 0
        };
        u32::try_from(pid).ok().filter(|pid| is_read && *pid > 0)
    }

    pub fn bring_forward(&self, pid: u32) -> bool {
        let Ok(pid) = i32::try_from(pid) else {
            return false;
        };
        let mut serial = Serial::default();
        // SAFETY: the resolved symbols have these signatures; the serial is written before it is
        // read and outlives both synchronous calls.
        unsafe {
            (self.serial_of)(pid, &raw mut serial) == 0
                && (self.set_front)(&raw const serial, 0, NO_WINDOWS) == 0
        }
    }
}

/// The processes whose executable is the bundle's main one.
pub fn running(bundle: &Bundle) -> Vec<u32> {
    let main = Path::new(&bundle.executable);
    let file = |path: &Path| path.metadata().ok().map(|m| (m.dev(), m.ino()));
    let Some(main_file) = file(main) else {
        return Vec::new();
    };
    process_query::all_pids()
        .into_iter()
        .filter(|pid| {
            let Some(path) = process::path(*pid) else {
                return false;
            };
            // One file can have several paths: Safari's lies behind a link in /Applications.
            path.file_name() == main.file_name()
                && (file(&path) == Some(main_file)
                    || (path.to_string_lossy().contains(TRANSLOCATED)
                        && process::bundle_id(*pid).as_ref() == Some(&bundle.id)))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{running, Processes};
    use crate::apps::seam::Bundle;

    #[test]
    fn every_symbol_resolves_and_a_process_that_does_not_exist_is_refused() {
        let processes = Processes::probe().expect("SkyLight symbols");
        assert!(!processes.bring_forward(u32::MAX), "no process id");
        assert!(!processes.bring_forward(i32::MAX.unsigned_abs()));
    }

    #[test]
    fn a_process_is_found_by_its_executable() {
        let of = |executable: &std::path::Path| Bundle {
            id: String::new(),
            path: String::new(),
            executable: executable.to_string_lossy().into_owned(),
        };
        let own = std::env::current_exe().expect("this test's executable");
        assert_eq!(running(&of(&own)), [std::process::id()]);
        assert_eq!(running(&of("/no/such/file".as_ref())), [0u32; 0]);
    }
}
