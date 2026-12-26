//! Win32 reads for a top-level window: its owner (pid, process creation time, executable name)
//! and the top-level window an element belongs to.

use std::ffi::c_void;

use uiautomation::{UIElement, UITreeWalker};
use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, FILETIME, HWND};
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetWindowThreadProcessId, IsWindow, GA_ROOT,
};

use crate::uia::seam::Owner;

/// Parent hops before a focus event is unattributable.
const MAX_PARENT_HOPS: usize = 32;

fn hwnd(raw: usize) -> HWND {
    HWND(std::ptr::with_exposed_provenance_mut::<c_void>(raw))
}

fn filetime(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

/// The owner of top-level window `id`; `None` when it is not a window or its process cannot
/// be opened for a limited query.
pub fn of(id: u32) -> Option<Owner> {
    let window = hwnd(usize::try_from(id).ok()?);
    // SAFETY: plain Win32 calls on a handle value; Win32 validates it.
    if !unsafe { IsWindow(Some(window)) }.as_bool() {
        return None;
    }
    let mut pid = 0_u32;
    // SAFETY: `pid` is a live local the call writes.
    unsafe { GetWindowThreadProcessId(window, Some(&raw mut pid)) };
    let (process_start, path) = process(pid)?;
    let app = image(&path);
    Some(Owner {
        pid,
        process_start,
        app,
    })
}

/// The file name of the program at `path`.
pub fn image(path: &str) -> String {
    path.rsplit(['\\', '/']).next().unwrap_or(path).to_owned()
}

/// When process `pid` started and the path of its program; `None` once it ended or when it
/// cannot be opened for a limited query.
pub fn process(pid: u32) -> Option<(u64, String)> {
    if pid == 0 {
        return None;
    }
    // SAFETY: a limited query handle, closed below on every path.
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut times = [FILETIME::default(); 4];
    let [created, exited, kernel, user] = &mut times;
    // SAFETY: four live locals the call writes.
    let started = unsafe { GetProcessTimes(process, created, exited, kernel, user) }
        .ok()
        .map(|()| filetime(times[0]));
    let mut path = [0_u16; 1024];
    let mut len = u32::try_from(path.len()).unwrap_or(0);
    // SAFETY: `path` holds `len` UTF-16 units and the call writes at most that many.
    let named = unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(path.as_mut_ptr()),
            &raw mut len,
        )
    };
    // SAFETY: the handle OpenProcess returned, closed once.
    let _ = unsafe { CloseHandle(process) };
    let path = named
        .ok()
        .map(|()| String::from_utf16_lossy(&path[..usize::try_from(len).unwrap_or(0)]))?;
    Some((started?, path))
}

/// The top-level window `element` belongs to: the nearest native window handle on its parent
/// chain, then that window's root.
pub fn root_of(walker: &UITreeWalker, element: &UIElement) -> Option<u32> {
    let mut current = element.clone();
    for _ in 0..MAX_PARENT_HOPS {
        if let Ok(handle) = current.get_native_window_handle() {
            let raw: isize = handle.into();
            if raw != 0 {
                let native = hwnd(usize::from_ne_bytes(raw.to_ne_bytes()));
                // SAFETY: Win32 validates the handle UIA reported before returning its root.
                let root = unsafe { GetAncestor(native, GA_ROOT) };
                return u32::try_from(root.0.addr()).ok().filter(|r| *r != 0);
            }
        }
        current = walker.get_parent(&current).ok()?;
    }
    None
}
