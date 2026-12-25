//! The Win32 half of the lease.

mod record;

use std::ffi::c_void;
use std::time::{Duration, Instant};

use omo_computer_core::backend::foreground::{Foreground, Origin, Visit};
use omo_computer_core::backend::{BackendResult, Delivered, TaggedInput};
use windows::core::BOOL;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, TRUE};
use windows::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTONULL};
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{SendInput, INPUT};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetCursorPos, GetForegroundWindow, GetSystemMetrics, GetWindowThreadProcessId,
    IsIconic, IsWindowVisible, SetForegroundWindow, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_SWAPBUTTON, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

use super::desk::{Desk, Pixel, Place, Screen, Window};
use super::entry::{Entry, Restored};
use super::input::Packet;
use super::lease::Lease;
use crate::desktop::{PlacementReader, WindowsPlacementReader};
use crate::guard::UserInput;
use record::record;

const PAUSE: Duration = Duration::from_millis(5);

/// The foreground lease of the live desktop.
#[derive(Debug, Default)]
pub struct Win32Foreground {
    lease: Lease,
    /// Without it nobody can tell whether the user acted.
    user_input: Option<Box<dyn UserInput>>,
}

impl Win32Foreground {
    /// See [`Lease::set_tag`].
    pub const fn set_tag(&mut self, tag: u64) {
        self.lease.set_tag(tag);
    }

    /// The lease tries a desktop switch a second time only while `user_input` stays as it was.
    pub fn listen(&mut self, user_input: Box<dyn UserInput>) {
        self.user_input = Some(user_input);
    }

    /// See [`Lease::attempt`].
    #[must_use]
    pub fn attempt(&mut self, window: &str) -> Entry {
        self.lease
            .attempt(&mut LiveDesk::new(self.user_input.as_deref()), window)
    }

    /// See [`Lease::restore_attempt`].
    #[must_use]
    pub fn restore_attempt(&mut self, observed: &Origin, desired: &Origin) -> Restored {
        self.lease.restore_attempt(
            &mut LiveDesk::new(self.user_input.as_deref()),
            observed,
            desired,
        )
    }

    /// Sends one event to the front window. See [`Lease::post`].
    ///
    /// # Errors
    /// As [`Lease::post`].
    pub fn post(&mut self, input: &TaggedInput) -> BackendResult<Delivered> {
        self.lease
            .post(&mut LiveDesk::new(self.user_input.as_deref()), input)
    }
}

impl Foreground for Win32Foreground {
    fn release_held(&mut self) {
        self.lease
            .release(&mut LiveDesk::new(self.user_input.as_deref()));
    }

    fn origin(&mut self) -> BackendResult<Origin> {
        self.lease
            .origin(&mut LiveDesk::new(self.user_input.as_deref()))
    }

    fn enter(&mut self, window: &str) -> BackendResult<Visit> {
        self.lease
            .enter(&mut LiveDesk::new(self.user_input.as_deref()), window)
    }

    fn restore(&mut self, observed: &Origin, desired: &Origin) -> BackendResult<Origin> {
        self.lease.restore(
            &mut LiveDesk::new(self.user_input.as_deref()),
            observed,
            desired,
        )
    }
}

/// What Windows refused to release until now gets a last try.
impl Drop for Win32Foreground {
    fn drop(&mut self) {
        self.lease
            .release(&mut LiveDesk::new(self.user_input.as_deref()));
    }
}

/// The desktop during one call. It counts in physical pixels, whatever the host process declared,
/// and stays on its thread with the COM apartment of its reader.
struct LiveDesk<'a> {
    user_input: Option<&'a dyn UserInput>,
    started: Instant,
    /// Opened by the first placement read; `Some(None)` when Windows has none to give.
    reader: Option<Option<WindowsPlacementReader>>,
    _pixels: PhysicalPixels,
}

impl<'a> LiveDesk<'a> {
    fn new(user_input: Option<&'a dyn UserInput>) -> Self {
        Self {
            user_input,
            started: Instant::now(),
            reader: None,
            _pixels: PhysicalPixels::enter(),
        }
    }
}

struct PhysicalPixels(DPI_AWARENESS_CONTEXT);

impl PhysicalPixels {
    fn enter() -> Self {
        // SAFETY: changes how this thread's own calls read coordinates.
        Self(unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) })
    }
}

impl Drop for PhysicalPixels {
    fn drop(&mut self) {
        // SAFETY: gives this thread back the context it had.
        unsafe { SetThreadDpiAwarenessContext(self.0) };
    }
}

pub(crate) fn handle(window: Window) -> HWND {
    HWND(std::ptr::without_provenance_mut::<c_void>(
        usize::try_from(window.0).unwrap_or_default(),
    ))
}

pub(crate) fn window(handle: HWND) -> Option<Window> {
    u32::try_from(handle.0.addr())
        .ok()
        .filter(|raw| *raw != 0)
        .map(Window)
}

pub(crate) fn front() -> Option<Window> {
    // SAFETY: reads one handle.
    window(unsafe { GetForegroundWindow() })
}

pub(crate) fn owner(window: Window) -> Option<u32> {
    let mut pid = 0;
    // SAFETY: `pid` is a live local; Win32 validates the handle.
    unsafe { GetWindowThreadProcessId(handle(window), Some(&raw mut pid)) };
    (pid != 0).then_some(pid)
}

/// The visible top-level windows, topmost first.
pub(crate) fn visible_windows() -> Vec<Window> {
    unsafe extern "system" fn add(found: HWND, all: LPARAM) -> BOOL {
        // SAFETY: `all` is the vector below, which outlives the enumeration and is only
        // touched here meanwhile.
        let all = unsafe {
            &mut *std::ptr::with_exposed_provenance_mut::<Vec<Window>>(all.0.cast_unsigned())
        };
        // SAFETY: Win32 validates the handle.
        if unsafe { IsWindowVisible(found) }.as_bool() {
            all.extend(window(found));
        }
        TRUE
    }
    let mut all: Vec<Window> = Vec::new();
    let target = LPARAM((&raw mut all).expose_provenance().cast_signed());
    // SAFETY: `add` runs on this thread before the call returns.
    let walked = unsafe { EnumWindows(Some(add), target) };
    // A walk cut short still found real windows; a missing one only leaves a desktop unnamed.
    drop(walked);
    all
}

impl Desk for LiveDesk<'_> {
    fn front(&mut self) -> Option<Window> {
        front()
    }

    fn owner(&mut self, window: Window) -> Option<u32> {
        owner(window)
    }

    fn minimized(&mut self, window: Window) -> bool {
        // SAFETY: Win32 validates the handle.
        unsafe { IsIconic(handle(window)) }.as_bool()
    }

    fn place(&mut self, window: Window) -> Place {
        let reader = self
            .reader
            .get_or_insert_with(|| WindowsPlacementReader::new().ok());
        let Some(reader) = reader else {
            return Place::Unknown;
        };
        match reader.is_on_current_desktop(window.0) {
            Ok(true) => Place::Here(reader.desktop_id(window.0)),
            Ok(false) => reader
                .desktop_id(window.0)
                .map_or(Place::Unknown, Place::Elsewhere),
            Err(_) => Place::Unknown,
        }
    }

    fn windows(&mut self) -> Vec<Window> {
        visible_windows()
    }

    fn activate(&mut self, window: Window) -> bool {
        // SAFETY: Win32 validates the handle.
        unsafe { SetForegroundWindow(handle(window)) }.as_bool()
    }

    fn pointer(&mut self) -> Option<Pixel> {
        let mut at = POINT::default();
        // SAFETY: `at` is a live local.
        unsafe { GetCursorPos(&raw mut at) }.ok()?;
        Some(Pixel { x: at.x, y: at.y })
    }

    fn screen(&mut self) -> Screen {
        // SAFETY: reads four system metrics.
        unsafe {
            Screen {
                left: GetSystemMetrics(SM_XVIRTUALSCREEN),
                top: GetSystemMetrics(SM_YVIRTUALSCREEN),
                width: GetSystemMetrics(SM_CXVIRTUALSCREEN),
                height: GetSystemMetrics(SM_CYVIRTUALSCREEN),
            }
        }
    }

    fn shows(&mut self, Pixel { x, y }: Pixel) -> bool {
        // SAFETY: a lookup by value.
        !unsafe { MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONULL) }.is_invalid()
    }

    fn swapped(&mut self) -> bool {
        // SAFETY: reads one system metric.
        unsafe { GetSystemMetrics(SM_SWAPBUTTON) != 0 }
    }

    fn send(&mut self, packets: &[Packet], tag: u64) -> usize {
        let inputs: Vec<INPUT> = packets.iter().map(|packet| record(*packet, tag)).collect();
        let size = i32::try_from(size_of::<INPUT>()).unwrap_or_default();
        // SAFETY: `inputs` is a live slice of whole records of the stated size.
        let taken = unsafe { SendInput(&inputs, size) };
        usize::try_from(taken).unwrap_or_default()
    }

    fn user_input(&mut self) -> Option<u64> {
        self.user_input?.count()
    }

    fn now_ms(&mut self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn pause(&mut self) {
        std::thread::sleep(PAUSE);
    }
}
