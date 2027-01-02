//! The desktop as the probe reads and drives it, without going through the lease.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
    MOUSEINPUT, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetForegroundWindow, SetCursorPos, SetForegroundWindow,
};

use crate::foremost;

const PATIENCE: Duration = Duration::from_secs(10);

pub struct Fixture {
    child: Child,
    lines: Receiver<String>,
    pub hwnd: u32,
}

impl Fixture {
    pub fn start(left: i32) -> Self {
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/lease_live/fixture.ps1");
        let mut child = Command::new("powershell.exe")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File"])
            .arg(script)
            .arg(left.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the fixture starts");
        let stdout = child.stdout.take().expect("stdout");
        let (send, lines) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if send.send(line).is_err() {
                    return;
                }
            }
        });
        let mut fixture = Self {
            child,
            lines,
            hwnd: 0,
        };
        let shown = fixture.line();
        fixture.hwnd = shown
            .strip_prefix("HWND ")
            .and_then(|hwnd| hwnd.parse().ok())
            .expect("the window's handle");
        fixture
    }

    pub fn id(&self) -> String {
        self.hwnd.to_string()
    }

    pub fn line(&self) -> String {
        self.lines
            .recv_timeout(Duration::from_secs(60))
            .expect("UNMEASURED: the fixture did not answer")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let stopped = self.child.kill().and_then(|()| self.child.wait());
        assert!(
            stopped.is_ok() || std::thread::panicking(),
            "fixture cleanup: {stopped:?}"
        );
    }
}

/// Reads until the desktop is as asked.
pub fn until(what: &str, done: impl FnMut() -> bool) {
    assert!(within(PATIENCE, done), "UNMEASURED: {what}");
}

/// Reads until the desktop is as asked; `false` when that did not come within `limit`.
pub fn within(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
    while !done() {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::yield_now();
    }
    true
}

pub fn front() -> u32 {
    // SAFETY: reads one handle.
    u32::try_from(unsafe { GetForegroundWindow() }.0.addr()).expect("a 32-bit handle")
}

pub fn pointer() -> (i32, i32) {
    let mut at = POINT::default();
    // SAFETY: `at` is a live local.
    unsafe { GetCursorPos(&raw mut at) }.expect("the pointer reads");
    (at.x, at.y)
}

pub fn put_pointer((x, y): (i32, i32)) {
    // SAFETY: a move by value.
    unsafe { SetCursorPos(x, y) }.expect("the pointer moves");
    assert_eq!(pointer(), (x, y));
}

fn inject(inputs: &[INPUT]) {
    let size = i32::try_from(size_of::<INPUT>()).expect("input size");
    // SAFETY: a live slice of whole records of the stated size.
    let taken = unsafe { SendInput(inputs, size) };
    assert_eq!(usize::try_from(taken), Ok(inputs.len()), "input injected");
}

/// The lease's way to the front: an empty mouse input carrying `tag`, then the activation call.
/// These are the same pair `Lease::take` makes: a tagged [`Packet::Blank`] and the activation.
pub fn activate(window: u32, tag: u64) {
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dwExtraInfo: usize::try_from(tag).expect("a 64-bit tag"),
                ..Default::default()
            },
        },
    };
    inject(&[input]);
    let window = HWND(std::ptr::without_provenance_mut(window as usize));
    // SAFETY: Win32 validates the handle. Whether it worked is read from the next front read.
    let _ = unsafe { SetForegroundWindow(window) };
}

/// Puts the origin in front the way a user's own click would have left it.
pub fn bring_to_front(hwnd: u32) {
    let window = HWND(std::ptr::without_provenance_mut(hwnd as usize));
    let claim = || {
        inject(&[INPUT {
            r#type: INPUT_MOUSE,
            ..Default::default()
        }]);
    };
    if let Err(why) = foremost::bring_to_front(window, claim) {
        panic!("UNMEASURED: the origin is {why}");
    }
}

/// Presses the keys together and lets go in reverse.
pub fn chord(keys: &[u16]) {
    let key = |code: u16, up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(code),
                dwFlags: if up {
                    KEYEVENTF_KEYUP
                } else {
                    Default::default()
                },
                ..Default::default()
            },
        },
    };
    let down = keys.iter().map(|code| key(*code, false));
    let up = keys.iter().rev().map(|code| key(*code, true));
    inject(&down.chain(up).collect::<Vec<_>>());
}
