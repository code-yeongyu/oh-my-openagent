//! The live Windows behind the assembly.

use std::time::{Duration, Instant};

use omo_computer_core::backend::{
    BackendClock, BackendResult, Colour, Delivered, Presence, TaggedInput,
};
use omo_computer_core::listing::Placement;
use omo_computer_core::session_state::Tristate;
use windows::core::w;
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowExW, GetAncestor, GetClassNameW, GetCursorPos, GetWindowLongPtrW, GetWindowTextW,
    IsHungAppWindow, WindowFromPoint, GA_ROOT, GWL_EXSTYLE, WS_EX_TRANSPARENT,
};

use super::host::{Aim, Host, Process, TopLevel};
use super::{assemble, Desktop, LeaseGuard, LeaseSurface, Pieces, Win32Backend};
use crate::capture::os::{facts, integrity, session_active, Os};
use crate::desktop::{placement, WindowsPlacementReader};
use crate::displays::{enumerate, Monitor, PhysicalPixels};
use crate::foreground::desk::Window;
use crate::foreground::os::{front, handle, owner, visible_windows, window};
use crate::foreground::Win32Foreground;
use crate::guard::os::DesktopHooks;
use crate::guard::{UserInput, Win32InputGuard};
use crate::presence::lease_border;
use crate::uia::os::owner::{image, process};
use crate::uia::os::Server;

/// The border before a session names its colour.
const UNNAMED: Colour = Colour {
    red: 0xFF,
    green: 0xFF,
    blue: 0xFF,
};

/// The desktop of this login session.
pub struct Live;

impl Desktop for Live {
    type Capture = Os;
    type Uia = Server;
    type Surface = Win32Foreground;
    type Host = LiveHost;
}

/// The backend of this desktop and the guard of its leases. Nothing on the desktop changes until
/// a session takes a lease.
#[must_use]
pub fn open() -> (
    Win32Backend<Live>,
    LeaseGuard<Win32InputGuard<DesktopHooks>>,
) {
    let pieces = Pieces {
        capture: Os::default(),
        uia: Server::start(),
        surface: Win32Foreground::default(),
        host: LiveHost {
            started: Instant::now(),
        },
    };
    assemble(pieces, Win32InputGuard::new(DesktopHooks))
}

impl LeaseSurface for Win32Foreground {
    fn set_tag(&mut self, tag: u64) {
        Self::set_tag(self, tag);
    }

    fn listen(&mut self, user_input: Box<dyn UserInput>) {
        Self::listen(self, user_input);
    }

    fn post(&mut self, input: &TaggedInput) -> BackendResult<Delivered> {
        Self::post(self, input)
    }
}

pub struct LiveHost {
    started: Instant,
}

impl BackendClock for LiveHost {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn wait_ms(&self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

/// The text a Win32 call writes to a buffer, cut at its length.
fn text(read: impl FnOnce(&mut [u16]) -> i32) -> String {
    let mut buffer = [0_u16; 512];
    let length = usize::try_from(read(&mut buffer)).unwrap_or(0);
    String::from_utf16_lossy(&buffer[..length.min(buffer.len())])
}

/// The process whose app `window` shows. A packaged app is drawn in a frame of the shell's, and
/// the app itself owns the core window inside it.
fn shown_process(window: HWND, pid: u32) -> Option<Process> {
    // SAFETY: a lookup among the children of `window`, which Win32 validates.
    let core = unsafe { FindWindowExW(Some(window), None, w!("Windows.UI.Core.CoreWindow"), None) };
    let pid = core
        .ok()
        .and_then(crate::foreground::os::window)
        .and_then(owner)
        .unwrap_or(pid);
    let (start, path) = process(pid)?;
    Some(Process {
        start,
        image: image(&path),
    })
}

fn describe(window: Window, reader: Option<&mut WindowsPlacementReader>) -> Option<TopLevel> {
    let native = handle(window);
    let pid = owner(window)?;
    let facts = facts(native)?;
    // SAFETY: Win32 validates the handle.
    let style = unsafe { GetWindowLongPtrW(native, GWL_EXSTYLE) };
    let click_through = isize::try_from(WS_EX_TRANSPARENT.0).is_ok_and(|bit| style & bit != 0);
    Some(TopLevel {
        window,
        pid,
        process: shown_process(native, pid),
        // SAFETY: each call writes at most the buffer it is given.
        class: text(|buffer| unsafe { GetClassNameW(native, buffer) }),
        // SAFETY: as above. The title of another process is read from the window manager, so a
        // hung app does not hold this up.
        title: text(|buffer| unsafe { GetWindowTextW(native, buffer) }),
        bounds: facts.frame_bounds,
        minimized: facts.iconic,
        cloaked: facts.cloaked,
        click_through,
        elevated: facts.elevated,
        placement: reader.map_or(Placement::Unknown, |reader| placement(reader, window.0)),
    })
}

impl Host for LiveHost {
    fn windows(&self) -> Vec<TopLevel> {
        let mut reader = WindowsPlacementReader::new().ok();
        visible_windows()
            .into_iter()
            .filter_map(|window| describe(window, reader.as_mut()))
            .collect()
    }

    fn monitors(&self) -> Vec<Monitor> {
        enumerate().unwrap_or_default()
    }

    fn receiver(&self, aim: Aim) -> Option<Window> {
        match aim {
            Aim::Keyboard => front(),
            Aim::Pointer => {
                let _physical = PhysicalPixels::enter()?;
                let mut at = POINT::default();
                // SAFETY: `at` is a live local; the rest are lookups by value.
                window(unsafe {
                    GetCursorPos(&raw mut at).ok()?;
                    GetAncestor(WindowFromPoint(at), GA_ROOT)
                })
            }
        }
    }

    fn owner(&self, window: Window) -> Option<u32> {
        owner(window)
    }

    fn is_elevated(&self, window: Window) -> bool {
        integrity::elevated(handle(window)) == Some(true)
    }

    fn is_hung(&self, window: Window) -> bool {
        // SAFETY: Win32 validates the handle.
        unsafe { IsHungAppWindow(handle(window)) }.as_bool()
    }

    fn is_running(&self, pid: u32, start: u64) -> bool {
        process(pid).is_some_and(|(started, _)| started == start)
    }

    fn executable_path(&self, pid: u32) -> Option<String> {
        process(pid).map(|(_, path)| path)
    }

    fn session_active(&self) -> Tristate {
        session_active()
    }

    fn presence(&self) -> Box<dyn Presence> {
        Box::new(lease_border(UNNAMED))
    }
}
