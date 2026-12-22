//! One of the fixture's forms, as the visibility rule sees it.

use std::time::Instant;

use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, HWND, POINT};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetWindowThreadProcessId, SetWindowPos, ShowWindowAsync, WindowFromPoint, GA_ROOT,
    HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_HIDE,
};

use crate::screen::{class_of, composed, gdi, Area, Rgb};
use crate::visible::{Desk, View};

pub struct Form {
    pub window: HWND,
    pub area: Area,
    pub colour: Rgb,
    pub deadline: Instant,
}

impl Form {
    /// The first window that a press at the middle or just inside a corner would reach instead.
    fn cover(&self) -> Option<HWND> {
        let Area(left, top, right, bottom) = self.area;
        let at = |x: usize, y: usize| POINT {
            x: i32::try_from(x).expect("a screen point"),
            y: i32::try_from(y).expect("a screen point"),
        };
        [
            at(left.midpoint(right), top.midpoint(bottom)),
            at(left + 1, top + 1),
            at(right - 2, top + 1),
            at(left + 1, bottom - 2),
            at(right - 2, bottom - 2),
        ]
        .into_iter()
        // SAFETY: two reads; Win32 validates the handle.
        .map(|point| unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) })
        .find(|window| *window != self.window)
    }
}

/// The program that owns `window`, or why it cannot be named.
fn program_of(window: HWND) -> String {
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
    match read {
        Ok(()) => String::from_utf16_lossy(&path[..length as usize]),
        Err(error) => format!("process {id} ({error})"),
    }
}

impl Desk for Form {
    type Window = HWND;

    fn view(&self) -> View<HWND> {
        if let Some(by) = self.cover() {
            let name = format!("{} of {}", class_of(by), program_of(by));
            return View::Covered { by, name };
        }
        let Area(left, top, right, bottom) = self.area;
        if gdi().count(self.area, self.colour) == (right - left) * (bottom - top) {
            View::Visible
        } else {
            View::Unpainted
        }
    }

    fn raise(&mut self) {
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
        // SAFETY: Win32 validates the handle.
        unsafe { SetWindowPos(self.window, Some(HWND_TOPMOST), 0, 0, 0, 0, flags) }
            .expect("the form is raised");
    }

    /// Hides it. The desktop is disposable, and whether it went is read from the next view.
    fn put_away(&mut self, window: HWND) {
        // SAFETY: Win32 validates the handle.
        let _ = unsafe { ShowWindowAsync(window, SW_HIDE) };
    }

    fn is_overdue(&self) -> bool {
        Instant::now() >= self.deadline
    }

    fn composed(&mut self) {
        composed();
    }
}
