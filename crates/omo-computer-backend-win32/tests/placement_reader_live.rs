#![cfg(windows)]

use omo_computer_backend_win32::desktop::{PlacementReader, WindowsPlacementReader};
use omo_computer_core::listing::Placement;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, GetForegroundWindow, WS_EX_NOACTIVATE, WS_POPUP,
};

struct OwnedFixture {
    hwnd: Option<HWND>,
}

impl OwnedFixture {
    fn new() -> Self {
        // SAFETY: the system STATIC class creates one hidden, non-activating window owned by this
        // test process; it has no foreground or input side effects.
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_NOACTIVATE,
                windows::core::w!("STATIC"),
                windows::core::w!("omo-placement-reader-fixture"),
                WS_POPUP,
                0,
                0,
                1,
                1,
                None,
                None,
                None,
                None,
            )
        }
        .expect("creating the owned fixture window");

        Self { hwnd: Some(hwnd) }
    }

    fn hwnd(&self) -> HWND {
        self.hwnd.expect("owned fixture is still alive")
    }

    fn destroy(mut self) {
        let hwnd = self.hwnd.take().expect("owned fixture is still alive");
        // SAFETY: this test owns the window and destroys it on its creating thread.
        unsafe {
            DestroyWindow(hwnd).expect("destroying the owned fixture window");
        }
    }
}

impl Drop for OwnedFixture {
    fn drop(&mut self) {
        // SAFETY: this test owns the window and destroys it on its creating thread.
        if let Some(hwnd) = self.hwnd.take() {
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
        }
    }
}

fn foreground_window() -> isize {
    // SAFETY: this is a read-only snapshot of the process-global foreground HWND.
    unsafe { GetForegroundWindow().0 as isize }
}

#[test]
#[ignore = "explicit Windows workflow_dispatch-only native placement probe"]
fn owned_fixture_current_and_unavailable_are_classified_without_foreground_changes() {
    let foreground_before = foreground_window();
    let fixture = OwnedFixture::new();
    let foreground_during = foreground_window();
    assert_eq!(
        foreground_during, foreground_before,
        "creating the hidden WS_EX_NOACTIVATE fixture must not change the foreground HWND"
    );

    let mut reader = WindowsPlacementReader::new().expect("virtual desktop manager");
    let hwnd = u32::try_from(fixture.hwnd().0 as usize).expect("Windows HWND fits backend handle");

    assert_eq!(
        reader
            .is_on_current_desktop(hwnd)
            .expect("owned fixture placement read"),
        true,
        "the owned hidden fixture must be on the current desktop"
    );
    assert_eq!(
        omo_computer_backend_win32::desktop::placement(&mut reader, 0),
        Placement::Unknown,
        "an unavailable HWND must remain non-actionable"
    );
    assert_eq!(
        omo_computer_backend_win32::desktop::placement(&mut reader, u32::MAX),
        Placement::Unknown,
        "an invalid HWND must remain non-actionable"
    );
    let foreground_after_reads = foreground_window();
    assert_eq!(
        foreground_after_reads, foreground_before,
        "placement reads must not change the foreground HWND"
    );

    fixture.destroy();
    assert_eq!(
        omo_computer_backend_win32::desktop::placement(&mut reader, hwnd),
        Placement::Unknown,
        "a destroyed/stale HWND must fail closed rather than reach COM as Current"
    );
    let foreground_after_destroy = foreground_window();
    assert_eq!(
        foreground_after_destroy, foreground_before,
        "destroying the hidden fixture must not change the foreground HWND"
    );
}
