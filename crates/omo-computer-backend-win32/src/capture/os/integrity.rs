//! Whether a window's process runs above the engine: its integrity level is higher, or Windows
//! refuses to let the engine read it.

use windows::core::Owned;
use windows::Win32::Foundation::{E_ACCESSDENIED, HANDLE, HWND};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

/// The integrity level of `process`, or `None` when its token cannot be read.
fn level(process: HANDLE) -> Option<u32> {
    let mut token = HANDLE::default();
    // SAFETY: an out-parameter; the handle it fills is owned right below.
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &raw mut token) }.ok()?;
    // SAFETY: `token` was just opened and nothing else closes it.
    let token = unsafe { Owned::new(token) };
    // Eight-byte words keep the label's pointer aligned; the label and its one-level SID need 28.
    let mut buffer = [0u64; 8];
    let size = u32::try_from(std::mem::size_of_val(&buffer)).ok()?;
    let mut needed = 0u32;
    // SAFETY: `buffer` is writable for `size` bytes.
    unsafe {
        GetTokenInformation(
            *token,
            TokenIntegrityLevel,
            Some(buffer.as_mut_ptr().cast()),
            size,
            &raw mut needed,
        )
    }
    .ok()?;
    // SAFETY: the call above filled an aligned TOKEN_MANDATORY_LABEL whose SID lies in `buffer`,
    // and the sub-authority read is the last one the SID counts.
    unsafe {
        let sid = (*buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        let last = (*GetSidSubAuthorityCount(sid)).checked_sub(1)?;
        Some(*GetSidSubAuthority(sid, u32::from(last)))
    }
}

/// `Some(true)` when the process owning `window` is out of the engine's reach, `None` when the
/// window or its process is gone.
pub(super) fn elevated(window: HWND) -> Option<bool> {
    let mut pid = 0u32;
    // SAFETY: an out-parameter; a dead window answers thread 0.
    if unsafe { GetWindowThreadProcessId(window, Some(&raw mut pid)) } == 0 {
        return None;
    }
    // SAFETY: a query-only open; the handle is owned right below.
    let target = match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
        // SAFETY: just opened, closed by nothing else.
        Ok(handle) => unsafe { Owned::new(handle) },
        Err(error) if error.code() == E_ACCESSDENIED => return Some(true),
        Err(_) => return None,
    };
    // SAFETY: a pseudo-handle for this process, which needs no close.
    let own = level(unsafe { GetCurrentProcess() });
    Some(match (own, level(*target)) {
        (Some(own), Some(theirs)) => theirs > own,
        (None, _) | (_, None) => true,
    })
}
