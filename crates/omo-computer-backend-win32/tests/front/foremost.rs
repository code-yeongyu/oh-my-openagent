//! A window that has to have the foreground, for the rows that type or take a lease.

use std::time::Instant;

use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SetForegroundWindow};

use super::front::rule::{establish, Desk, View};
use super::front::{clear, composed, name_of, PATIENCE};

struct Foremost<C> {
    window: HWND,
    claim: C,
    deadline: Instant,
}

impl<C: FnMut()> Desk for Foremost<C> {
    fn view(&self) -> View {
        // SAFETY: reads one handle.
        let front = unsafe { GetForegroundWindow() };
        if front == self.window {
            View::Ready
        } else if front.is_invalid() {
            View::Unpainted
        } else {
            View::Behind(name_of(front))
        }
    }

    fn raise(&mut self) {
        (self.claim)();
        // SAFETY: Win32 validates the handle. Whether it worked is read from the next view.
        let _ = unsafe { SetForegroundWindow(self.window) };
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

/// Brings `window` to the front. `claim` posts an input that does nothing: Windows lets the process
/// that made the last input choose the window in front.
///
/// # Errors
/// What was in front instead.
pub fn bring_to_front(window: HWND, claim: impl FnMut()) -> Result<(), String> {
    establish(&mut Foremost {
        window,
        claim,
        deadline: Instant::now() + PATIENCE,
    })
}
