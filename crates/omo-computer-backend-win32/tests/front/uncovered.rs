//! A window that has to be seen whole, for the rows that read pixels.

use std::time::Instant;

use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetWindowRect, SetWindowPos, WindowFromPoint, GA_ROOT, HWND_TOPMOST,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
};

use super::front::rule::{establish, Desk, View};
use super::front::{clear, composed, name_of, PATIENCE};

struct Uncovered<P> {
    window: HWND,
    is_painted: P,
    deadline: Instant,
}

impl<P> Uncovered<P> {
    /// The first window that a press at the middle or just inside a corner would reach instead.
    fn cover(&self) -> Option<HWND> {
        let mut area = RECT::default();
        // SAFETY: `area` is a live local; Win32 validates the handle.
        unsafe { GetWindowRect(self.window, &raw mut area) }.expect("the window's place");
        let at = |x, y| POINT { x, y };
        [
            at(
                area.left.midpoint(area.right),
                area.top.midpoint(area.bottom),
            ),
            at(area.left + 1, area.top + 1),
            at(area.right - 2, area.top + 1),
            at(area.left + 1, area.bottom - 2),
            at(area.right - 2, area.bottom - 2),
        ]
        .into_iter()
        // SAFETY: two reads; Win32 validates the handle.
        .map(|point| unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) })
        .find(|window| *window != self.window)
    }
}

impl<P: Fn() -> bool> Desk for Uncovered<P> {
    fn view(&self) -> View {
        if let Some(cover) = self.cover() {
            View::Behind(name_of(cover))
        } else if (self.is_painted)() {
            View::Ready
        } else {
            View::Unpainted
        }
    }

    fn raise(&mut self) {
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
        // SAFETY: Win32 validates the handle.
        unsafe { SetWindowPos(self.window, Some(HWND_TOPMOST), 0, 0, 0, 0, flags) }
            .expect("the window is raised");
    }

    fn clear(&mut self) {
        clear(self.window);
    }

    fn is_overdue(&self) -> bool {
        Instant::now() >= self.deadline
    }

    fn composed(&mut self) {
        composed();
    }
}

/// Puts `window` on top of the topmost windows. `is_painted` reads its pixels off the screen.
///
/// # Errors
/// What covered it instead.
pub fn uncover(window: HWND, is_painted: impl Fn() -> bool) -> Result<(), String> {
    establish(&mut Uncovered {
        window,
        is_painted,
        deadline: Instant::now() + PATIENCE,
    })
}
