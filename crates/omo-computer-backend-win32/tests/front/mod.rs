//! The one way a live row gets its window in front or uncovered. The rule is in `rule`; the hosts it
//! may close are named only in `clear-first-sign-in.ps1`, which the PowerShell rows call as well.

pub mod rule;

use std::process::{Command, Stdio};
use std::time::Duration;

use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, HWND};
use windows::Win32::Graphics::Dwm::DwmFlush;
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{GetClassNameW, GetWindowThreadProcessId};

pub const PATIENCE: Duration = Duration::from_secs(10);

/// Closes the first sign-in, search and start windows in the way of `window`. The script prints a
/// `LEG front` row for each window it found there.
pub fn clear(window: HWND) {
    let script = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../script/qa/computer/pool/clear-first-sign-in.ps1"
    );
    let ended = Command::new("powershell.exe")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(script)
        .arg("-Window")
        .arg(window.0.addr().to_string())
        .stdin(Stdio::null())
        .status()
        .expect("the clearing script starts");
    assert!(
        ended.success(),
        "UNMEASURED: the clearing script ended with {ended}"
    );
}

/// Waits for the compositor to present once.
pub fn composed() {
    // SAFETY: blocks until the next present.
    unsafe { DwmFlush() }.expect("the compositor presents");
}

pub fn class_of(window: HWND) -> String {
    let mut name = [0_u16; 128];
    // SAFETY: a read into a live local; Win32 validates the handle.
    let length = unsafe { GetClassNameW(window, &mut name) };
    String::from_utf16_lossy(&name[..usize::try_from(length).expect("class name length")])
}

/// The class of `window` and the program that owns it, or why that cannot be named.
pub fn name_of(window: HWND) -> String {
    let mut id = 0;
    let mut path = [0_u16; 512];
    let mut length = u32::try_from(path.len()).expect("a path length");
    // SAFETY: every out-pointer is a live local, `length` is the buffer's, and the handle is
    // closed here.
    let read = unsafe {
        GetWindowThreadProcessId(window, Some(&raw mut id));
        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, id).and_then(|process| {
            let path = PWSTR(path.as_mut_ptr());
            let read =
                QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, path, &raw mut length);
            CloseHandle(process).and(read)
        })
    };
    let program = match read {
        Ok(()) => String::from_utf16_lossy(&path[..length as usize]),
        Err(error) => format!("process {id} ({error})"),
    };
    format!("{} of {program}", class_of(window))
}
