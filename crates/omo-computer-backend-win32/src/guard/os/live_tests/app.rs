//! The app in front: a window that reports each key that reached it.

use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DispatchMessageW, GetForegroundWindow, GetMessageW, PostThreadMessageW,
    SetForegroundWindow, MSG, WINDOW_EX_STYLE, WM_KEYDOWN, WM_QUIT, WS_EX_TOPMOST, WS_POPUP,
    WS_VISIBLE,
};

use super::post::{motion, post};

const PATIENCE: Duration = Duration::from_secs(10);

pub struct App {
    pressed: Receiver<u16>,
    thread: u32,
    worker: Option<std::thread::JoinHandle<()>>,
}

/// Reads until it holds.
pub fn until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + PATIENCE;
    while !done() {
        assert!(Instant::now() < deadline, "not in time: {what}");
        std::thread::yield_now();
    }
}

impl App {
    pub fn in_front() -> Self {
        let (press, pressed) = channel();
        let (ready, shown) = channel();
        let worker = std::thread::spawn(move || {
            let style: WINDOW_EX_STYLE = WS_EX_TOPMOST;
            // SAFETY: a system window class, no parent, menu, module or parameter.
            let window = unsafe {
                CreateWindowExW(
                    style,
                    w!("EDIT"),
                    w!("omo-input-guard-fixture"),
                    WS_POPUP | WS_VISIBLE,
                    200,
                    200,
                    300,
                    200,
                    None,
                    None,
                    None,
                    None,
                )
            }
            .expect("the window opens");
            // SAFETY: reads this thread's id.
            let id = unsafe { windows::Win32::System::Threading::GetCurrentThreadId() };
            ready.send((window.0.addr(), id)).expect("the test waits");
            let mut message = MSG::default();
            // SAFETY: `message` is a live local; every message comes from GetMessageW.
            while unsafe { GetMessageW(&raw mut message, None, 0, 0) }.0 > 0 {
                if message.message == WM_KEYDOWN {
                    let code = u16::try_from(message.wParam.0).expect("a virtual key");
                    if press.send(code).is_err() {
                        return;
                    }
                }
                // SAFETY: as above.
                unsafe { DispatchMessageW(&raw const message) };
            }
        });
        let (window, thread) = shown.recv_timeout(PATIENCE).expect("the window opened");
        let app = Self {
            pressed,
            thread,
            worker: Some(worker),
        };
        // Windows lets the process that made the last input choose the window in front.
        post(&[motion(0, 0)]).expect("UNMEASURED: no input may be posted");
        let handle = HWND(std::ptr::without_provenance_mut(window));
        // SAFETY: Windows validates the handle.
        let _ = unsafe { SetForegroundWindow(handle) };
        // SAFETY: reads one handle.
        until(
            "the app is in front",
            || unsafe { GetForegroundWindow() } == handle,
        );
        app
    }

    /// Every key that arrived, up to and with `last`.
    pub fn pressed_up_to(&self, last: u16) -> Vec<u16> {
        let mut all = Vec::new();
        while all.last() != Some(&last) {
            let next = self.pressed.recv_timeout(PATIENCE);
            all.push(next.unwrap_or_else(|_| panic!("key {last:#x} never arrived after {all:x?}")));
        }
        all
    }
}

impl Drop for App {
    fn drop(&mut self) {
        // SAFETY: ends the message loop above, which destroys the window with its thread.
        let told = unsafe { PostThreadMessageW(self.thread, WM_QUIT, WPARAM(0), LPARAM(0)) };
        let ended = self.worker.take().map(std::thread::JoinHandle::join);
        let clean = told.is_ok() && matches!(ended, Some(Ok(())));
        assert!(clean || std::thread::panicking(), "app cleanup failed");
    }
}
