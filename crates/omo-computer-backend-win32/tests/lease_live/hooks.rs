//! What a low-level hook sees of the injected input: the tag each event carries.

use std::cell::RefCell;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::thread::JoinHandle;
use std::time::Duration;

use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx,
    KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLKHF_UP, LLMHF_INJECTED, MSG, MSLLHOOKSTRUCT, WH_KEYBOARD_LL,
    WH_MOUSE_LL, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_QUIT,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seen {
    Move { at: (i32, i32), tag: usize },
    Mouse { message: u32, tag: usize },
    Key { code: u32, down: bool, tag: usize },
}

impl Seen {
    pub const fn tag(self) -> usize {
        match self {
            Self::Move { tag, .. } | Self::Mouse { tag, .. } | Self::Key { tag, .. } => tag,
        }
    }

    pub const fn is_press(self) -> bool {
        matches!(self, Self::Mouse { message, .. } if message == WM_LBUTTONDOWN || message == WM_LBUTTONUP)
    }
}

thread_local! {
    /// Hooks run on the thread that installed them.
    static SEEN: RefCell<Option<Sender<Seen>>> = const { RefCell::new(None) };
}

fn record(seen: Seen) {
    SEEN.with_borrow(|to| {
        if let Some(to) = to {
            let _ = to.send(seen);
        }
    });
}

unsafe extern "system" fn mouse(code: i32, message: WPARAM, event: LPARAM) -> LRESULT {
    if code >= 0 {
        // SAFETY: a non-negative code promises a live MSLLHOOKSTRUCT.
        let event = unsafe {
            &*std::ptr::with_exposed_provenance::<MSLLHOOKSTRUCT>(event.0.cast_unsigned())
        };
        if event.flags & LLMHF_INJECTED != 0 {
            let message = u32::try_from(message.0).expect("a message");
            let tag = event.dwExtraInfo;
            record(if message == WM_MOUSEMOVE {
                let at = (event.pt.x, event.pt.y);
                Seen::Move { at, tag }
            } else {
                Seen::Mouse { message, tag }
            });
        }
    }
    // SAFETY: passes the call on unchanged.
    unsafe { CallNextHookEx(None, code, message, event) }
}

unsafe extern "system" fn keyboard(code: i32, message: WPARAM, event: LPARAM) -> LRESULT {
    if code >= 0 {
        // SAFETY: a non-negative code promises a live KBDLLHOOKSTRUCT.
        let event = unsafe {
            &*std::ptr::with_exposed_provenance::<KBDLLHOOKSTRUCT>(event.0.cast_unsigned())
        };
        if event.flags.contains(LLKHF_INJECTED) {
            record(Seen::Key {
                code: event.vkCode,
                down: !event.flags.contains(LLKHF_UP),
                tag: event.dwExtraInfo,
            });
        }
    }
    // SAFETY: passes the call on unchanged.
    unsafe { CallNextHookEx(None, code, message, event) }
}

pub struct Hooks {
    seen: Receiver<Seen>,
    thread: u32,
    worker: Option<JoinHandle<()>>,
}

impl Hooks {
    pub fn start() -> Self {
        let (to, seen) = channel();
        let (ready, started) = channel();
        let worker = std::thread::spawn(move || {
            SEEN.set(Some(to));
            // SAFETY: both callbacks have the hook signature and this thread runs the message
            // loop they need until it is told to quit.
            unsafe {
                let module = GetModuleHandleW(None).expect("this module").into();
                let mouse = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), Some(module), 0);
                let keyboard = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), Some(module), 0);
                let (mouse, keyboard) = (mouse.expect("mouse hook"), keyboard.expect("key hook"));
                ready.send(GetCurrentThreadId()).expect("the probe waits");
                let mut message = MSG::default();
                while GetMessageW(&raw mut message, None, 0, 0).as_bool() {}
                UnhookWindowsHookEx(mouse).expect("unhooks");
                UnhookWindowsHookEx(keyboard).expect("unhooks");
            }
        });
        let thread = started
            .recv_timeout(Duration::from_secs(10))
            .expect("UNMEASURED: the hooks were not installed");
        Self {
            seen,
            thread,
            worker: Some(worker),
        }
    }

    /// Everything seen up to and with the first move to `at` after a press.
    pub fn up_to_return(&self, at: (i32, i32)) -> Vec<Seen> {
        let mut all: Vec<Seen> = Vec::new();
        loop {
            let next = self.seen.recv_timeout(Duration::from_secs(10));
            let next = next.unwrap_or_else(|_| panic!("no move to {at:?} after {all:?}"));
            all.push(next);
            let back = matches!(next, Seen::Move { at: there, .. } if there == at);
            if back && all.iter().any(|seen| seen.is_press()) {
                return all;
            }
        }
    }
}

impl Drop for Hooks {
    fn drop(&mut self) {
        // SAFETY: ends the message loop of the thread above.
        let told = unsafe { PostThreadMessageW(self.thread, WM_QUIT, WPARAM(0), LPARAM(0)) };
        let ended = self.worker.take().map(JoinHandle::join);
        let clean = told.is_ok() && matches!(ended, Some(Ok(())));
        assert!(clean || std::thread::panicking(), "hook cleanup failed");
    }
}
