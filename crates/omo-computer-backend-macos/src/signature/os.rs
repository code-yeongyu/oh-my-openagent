//! `csops`: what the kernel knows of the code a process runs. It reads no file and never prompts.

use std::ffi::{c_void, CStr};
use std::io::{Error, ErrorKind};

use super::{Answers, Signature, CDHASH_BYTES};
use crate::capture::os::symbols;

const STATUS: u32 = 0;
const CDHASH: u32 = 5;
const TEAM_ID: u32 = 14;
/// The kernel puts four unused bytes and the big-endian length of the whole answer before a text.
const TEXT_AT: usize = 8;
/// A team id has ten characters.
const TEXT_BYTES: usize = 64;

type CsOps = unsafe extern "C" fn(libc::pid_t, u32, *mut c_void, usize) -> i32;

fn ask(csops: CsOps, pid: libc::pid_t, what: u32, answer: &mut [u8]) -> Result<(), ErrorKind> {
    // SAFETY: the resolved symbol's signature; the kernel writes at most `answer.len()` bytes.
    let code = unsafe { csops(pid, what, answer.as_mut_ptr().cast(), answer.len()) };
    if code == 0 {
        Ok(())
    } else {
        Err(Error::last_os_error().kind())
    }
}

/// The signature of the code `pid` runs now.
pub fn of(pid: u32) -> Signature {
    let (Ok(pid), Some(csops)) = (
        libc::pid_t::try_from(pid),
        symbols::lookup::<CsOps>(c"csops"),
    ) else {
        return Signature::Unreadable;
    };
    let mut flags = [0; 4];
    let mut cdhash = [0; CDHASH_BYTES];
    let mut team = [0; TEXT_BYTES];
    Answers {
        flags: ask(csops, pid, STATUS, &mut flags)
            .ok()
            .map(|()| u32::from_ne_bytes(flags)),
        cdhash: ask(csops, pid, CDHASH, &mut cdhash).ok().map(|()| cdhash),
        team: match ask(csops, pid, TEAM_ID, &mut team) {
            Ok(()) => CStr::from_bytes_until_nul(&team[TEXT_AT..])
                .ok()
                .and_then(|text| text.to_str().ok())
                .map(|text| Some(text.to_owned())),
            Err(ErrorKind::NotFound) => Some(None),
            Err(_) => None,
        },
    }
    .into()
}

#[cfg(test)]
mod tests {
    use super::{of, Signature};

    #[test]
    fn a_process_of_macos_is_signed_and_one_that_does_not_exist_is_unreadable() {
        let launchd = of(1);
        assert!(matches!(launchd, Signature::Signed { .. }), "{launchd:?}");
        assert_eq!(of(i32::MAX.unsigned_abs()), Signature::Unreadable);
        assert_eq!(of(u32::MAX), Signature::Unreadable);
    }
}
