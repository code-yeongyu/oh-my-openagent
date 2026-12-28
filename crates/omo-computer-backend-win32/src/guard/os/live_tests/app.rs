//! The app in front: a window that reports each key, click and wheel notch that reached it.

use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DispatchMessageW, GetCursorPos, GetMessageW, PostThreadMessageW,
    WindowFromPoint, MSG, WINDOW_EX_STYLE, WM_KEYDOWN, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN,
    WM_LBUTTONUP, WM_MOUSEWHEEL, WM_QUIT, WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
};

use super::foremost::bring_to_front;
use super::front::name_of;
use super::post::{motion, post};

const PATIENCE: Duration = Duration::from_secs(10);

pub struct App {
    pressed: Receiver<(u16, Instant)>,
    pointed: Receiver<u32>,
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
        let (point, pointed) = channel();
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
                let is_heard = match message.message {
                    WM_KEYDOWN => {
                        let code = u16::try_from(message.wParam.0).expect("a virtual key");
                        press.send((code, Instant::now())).is_ok()
                    }
                    WM_LBUTTONDOWN | WM_LBUTTONUP | WM_LBUTTONDBLCLK | WM_MOUSEWHEEL => {
                        point.send(message.message).is_ok()
                    }
                    _ => true,
                };
                if !is_heard {
                    return;
                }
                // SAFETY: as above.
                unsafe { DispatchMessageW(&raw const message) };
            }
        });
        let (window, thread) = shown.recv_timeout(PATIENCE).expect("the window opened");
        let app = Self {
            pressed,
            pointed,
            thread,
            worker: Some(worker),
        };
        let handle = HWND(std::ptr::without_provenance_mut(window));
        let claim = || post(&[motion(0, 0, 0)]).expect("UNMEASURED: no input may be posted");
        if let Err(why) = bring_to_front(handle, claim) {
            panic!("UNMEASURED: the app is {why}");
        }
        app
    }

    /// Every key that arrived, up to and with `last`.
    pub fn pressed_up_to(&self, last: u16) -> Vec<u16> {
        up_to(|| Some(self.pressed.recv_timeout(PATIENCE).ok()?.0), last)
    }

    /// The next key that arrived, and when it did.
    pub fn next_press(&self) -> (u16, Instant) {
        self.pressed.recv_timeout(PATIENCE).expect("a key arrives")
    }

    /// Every button and wheel message that arrived, up to and with `last`.
    pub fn pointed_up_to(&self, last: u32) -> Vec<u32> {
        // Read now: a window that lay over the app may be gone once the wait is over.
        let under = under_pointer();
        let next = || self.pointed.recv_timeout(PATIENCE);
        up_to(
            || {
                next()
                    .inspect_err(|_| println!("LEG under the pointer: {under}"))
                    .ok()
            },
            last,
        )
    }
}

/// The window that gets a click now.
fn under_pointer() -> String {
    let mut at = POINT::default();
    // SAFETY: `at` is a live local; the other call takes it by value.
    let window = unsafe {
        GetCursorPos(&raw mut at).expect("the pointer is somewhere");
        WindowFromPoint(at)
    };
    name_of(window)
}

fn up_to<T: Copy + PartialEq + std::fmt::LowerHex + std::fmt::Debug>(
    arrived: impl Fn() -> Option<T>,
    last: T,
) -> Vec<T> {
    let mut all = Vec::new();
    while all.last() != Some(&last) {
        all.push(arrived().unwrap_or_else(|| panic!("{last:#x} never arrived after {all:x?}")));
    }
    all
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
