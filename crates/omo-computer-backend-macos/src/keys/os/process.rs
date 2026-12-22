//! Processes as the window server names them, and the focus records posted to one.

use crate::capture::os::symbols;
use crate::keys::records::RECORD_LENGTH;

/// A `ProcessSerialNumber`.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Serial {
    high: u32,
    low: u32,
}

type PostRecord = unsafe extern "C" fn(*const Serial, *const u8) -> i32;
type FrontProcess = unsafe extern "C" fn(*mut Serial) -> i32;
type SerialOfPid = unsafe extern "C" fn(i32, *mut Serial) -> i32;
type PidOfSerial = unsafe extern "C" fn(*const Serial, *mut i32) -> i32;

pub struct Processes {
    post_record: PostRecord,
    front: FrontProcess,
    serial_of: SerialOfPid,
    pid_of: PidOfSerial,
}

impl Processes {
    pub fn probe() -> Option<Self> {
        Some(Self {
            post_record: symbols::lookup(c"SLPSPostEventRecordTo")?,
            front: symbols::lookup(c"_SLPSGetFrontProcess")?,
            serial_of: symbols::lookup(c"GetProcessForPID")?,
            pid_of: symbols::lookup(c"GetProcessPID")?,
        })
    }

    /// The front process from the window server. Accessibility would name the application the
    /// engine just made active, and AppKit needs a run loop to see a change.
    pub fn front(&self) -> Option<u32> {
        let mut serial = Serial::default();
        let mut pid = 0i32;
        // SAFETY: the resolved symbols have these signatures; both outputs are writable.
        let read = unsafe {
            (self.front)(&raw mut serial) == 0
                && (self.pid_of)(&raw const serial, &raw mut pid) == 0
        };
        u32::try_from(pid).ok().filter(|pid| read && *pid > 0)
    }

    pub fn serial(&self, pid: u32) -> Option<Serial> {
        let pid = i32::try_from(pid).ok()?;
        let mut serial = Serial::default();
        // SAFETY: the resolved symbol's signature; `serial` is writable.
        (unsafe { (self.serial_of)(pid, &raw mut serial) } == 0).then_some(serial)
    }

    /// Posts `records` in order to `pid`; `false` when it has no serial number or one is refused.
    pub fn post(&self, pid: u32, records: &[[u8; RECORD_LENGTH]]) -> bool {
        let Some(serial) = self.serial(pid) else {
            return false;
        };
        records.iter().all(|record| {
            // SAFETY: the serial and the whole record outlive the synchronous call.
            unsafe { (self.post_record)(&raw const serial, record.as_ptr()) == 0 }
        })
    }
}
