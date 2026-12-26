//! The Win32 half: one layered popup per monitor, shaped to the border, on a thread that runs
//! its message loop.

mod displays;

use std::ffi::c_void;
use std::sync::OnceLock;
use std::time::Duration;

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    CombineRgn, CreateRectRgn, CreateSolidBrush, DeleteObject, FillRect, SetWindowRgn,
    UpdateWindow, HDC, HRGN, RGN_DIFF, RGN_ERROR,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect, GetMessageW,
    GetWindowDisplayAffinity, GetWindowLongPtrW, IsWindowVisible, PeekMessageW, PostThreadMessageW,
    RegisterClassExW, SetLayeredWindowAttributes, SetWindowDisplayAffinity, SetWindowLongPtrW,
    SetWindowPos, GWLP_USERDATA, GWL_EXSTYLE, HWND_TOPMOST, LWA_ALPHA, MSG, PM_NOREMOVE,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, WINDOW_DISPLAY_AFFINITY,
    WINDOW_EX_STYLE, WM_APP, WM_DISPLAYCHANGE, WM_DPICHANGED, WM_ERASEBKGND, WNDCLASSEXW, WS_POPUP,
};

use super::mark::{Colour, Facts, Fault, Monitor, EXCLUDED_FROM_CAPTURE, INERT};
use super::raise::{Desktop, Event, Stopper};
use super::surface::Surface;

const CLASS: PCWSTR = w!("OmoComputerPresence");
const DISPLAYS_CHANGED: u32 = WM_APP + 1;
const STOP: u32 = WM_APP + 2;
/// How long the window thread may take to put the marks up or down.
const PATIENCE: Duration = Duration::from_secs(5);

/// The border on every monitor in the session's colour, as the engine's presence surface.
pub type Win32Presence = Surface<Win32Desktop>;

/// A lease border in `colour`, with nothing on screen yet.
#[must_use]
pub const fn lease_border(colour: Colour) -> Win32Presence {
    Surface::new(colour, PATIENCE)
}

pub struct Win32Desktop {
    thread: u32,
    instance: HINSTANCE,
    colour: COLORREF,
}

pub struct WindowThread(u32);

impl Stopper for WindowThread {
    fn stop(&self) {
        // SAFETY: posts a plain message; Win32 validates the thread id. It fails only when the
        // thread is already gone, which is what stopping it asks for.
        let _ = unsafe { PostThreadMessageW(self.0, STOP, WPARAM(0), LPARAM(0)) };
    }
}

impl Desktop for Win32Desktop {
    type Spec = Colour;
    type Mark = HWND;
    type Stopper = WindowThread;

    fn paint(spec: &mut Colour, colour: Colour) {
        *spec = colour;
    }

    fn open(colour: Colour) -> Result<Self, Fault> {
        // SAFETY: changes only this thread's own DPI context; null reports a refusal.
        let context =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        if context.is_invalid() {
            return Err(Fault::Open);
        }
        let mut message = MSG::default();
        // SAFETY: `message` is a live local. The peek creates this thread's message queue, which
        // a posted stop needs; whether a message waits does not matter.
        let _ = unsafe { PeekMessageW(&raw mut message, None, 0, 0, PM_NOREMOVE) };
        // SAFETY: reads the calling thread's id.
        let thread = unsafe { GetCurrentThreadId() };
        Ok(Self {
            thread,
            instance: class_instance()?,
            colour: COLORREF(u32::from_le_bytes([
                colour.red,
                colour.green,
                colour.blue,
                0,
            ])),
        })
    }

    fn stopper(&self) -> WindowThread {
        WindowThread(self.thread)
    }

    fn monitors(&mut self) -> Result<Vec<Monitor>, Fault> {
        displays::read()
    }

    fn create(&mut self, monitor: Monitor) -> Result<HWND, Fault> {
        // SAFETY: the class is registered for `instance` and every handle is this process's own.
        let window = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(INERT),
                CLASS,
                w!(""),
                WS_POPUP,
                monitor.left,
                monitor.top,
                monitor.width,
                monitor.height,
                None,
                None,
                Some(self.instance),
                None,
            )
        }
        .map_err(|_| Fault::Create)?;
        if self.dress(window, monitor).is_none() {
            self.destroy(window);
            return Err(Fault::Create);
        }
        Ok(window)
    }

    fn exclude(&mut self, mark: &HWND) {
        // SAFETY: the mark is a window of this thread. A refusal reads back through `facts`.
        let _ = unsafe {
            SetWindowDisplayAffinity(*mark, WINDOW_DISPLAY_AFFINITY(EXCLUDED_FROM_CAPTURE))
        };
    }

    fn facts(&mut self, mark: &HWND) -> Facts {
        let mut affinity = 0_u32;
        // SAFETY: reads of a window of this thread; `affinity` is a live local.
        unsafe {
            let read = GetWindowDisplayAffinity(*mark, &raw mut affinity);
            let styles = GetWindowLongPtrW(*mark, GWL_EXSTYLE).to_le_bytes();
            Facts {
                affinity: read.ok().map(|()| affinity),
                ex_style: u32::from_le_bytes([styles[0], styles[1], styles[2], styles[3]]),
                visible: IsWindowVisible(*mark).as_bool(),
            }
        }
    }

    fn reveal(&mut self, mark: &HWND) {
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW;
        // SAFETY: the mark is a window of this thread. A refusal reads back through `facts`.
        unsafe {
            let _ = SetWindowPos(*mark, Some(HWND_TOPMOST), 0, 0, 0, 0, flags);
            // Paints now instead of at the first turn of the message loop.
            let _ = UpdateWindow(*mark);
        }
    }

    fn destroy(&mut self, mark: HWND) {
        // SAFETY: the mark is a window of this thread, destroyed once. Windows also destroys a
        // thread's windows when it ends, so a refusal here cannot leave one behind.
        let _ = unsafe { DestroyWindow(mark) };
    }

    fn next_event(&mut self) -> Event {
        let mut message = MSG::default();
        loop {
            // SAFETY: `message` is a live local; 0 is WM_QUIT and -1 an error, and both end the
            // surface.
            let more = unsafe { GetMessageW(&raw mut message, None, 0, 0) };
            if more.0 <= 0 {
                return Event::Stop;
            }
            match (message.hwnd.is_invalid(), message.message) {
                (true, STOP) => return Event::Stop,
                (true, DISPLAYS_CHANGED) => return Event::DisplaysChanged,
                // SAFETY: dispatches the message Windows just filled in.
                _ => unsafe {
                    DispatchMessageW(&raw const message);
                },
            }
        }
    }
}

impl Win32Desktop {
    /// Shapes the window to the border and gives it its colour, so only the border is painted
    /// or hit.
    fn dress(&self, window: HWND, monitor: Monitor) -> Option<()> {
        let (width, height, border) = (monitor.width, monitor.height, monitor.border());
        let ring = Region::rect(0, 0, width, height)?;
        let hole = Region::rect(border, border, width - border, height - border)?;
        // SAFETY: two live regions and a window of this thread. Windows owns the region once
        // SetWindowRgn succeeds, so it is forgotten then and only then.
        unsafe {
            if CombineRgn(Some(ring.0), Some(ring.0), Some(hole.0), RGN_DIFF) == RGN_ERROR {
                return None;
            }
            if SetWindowRgn(window, Some(ring.0), false) == 0 {
                return None;
            }
            std::mem::forget(ring);
            let colour = isize::try_from(self.colour.0).ok()?;
            SetWindowLongPtrW(window, GWLP_USERDATA, colour);
            SetLayeredWindowAttributes(window, COLORREF(0), 255, LWA_ALPHA).ok()
        }
    }
}

/// A GDI region freed on drop.
struct Region(HRGN);

impl Region {
    fn rect(left: i32, top: i32, right: i32, bottom: i32) -> Option<Self> {
        // SAFETY: makes a new region from plain numbers.
        let region = unsafe { CreateRectRgn(left, top, right, bottom) };
        (!region.is_invalid()).then_some(Self(region))
    }
}

impl Drop for Region {
    fn drop(&mut self) {
        // SAFETY: this value still owns the region.
        let _ = unsafe { DeleteObject(self.0.into()) };
    }
}

/// The module the marks' window class is registered for, registering it on first use. The class
/// lives as long as the process.
fn class_instance() -> Result<HINSTANCE, Fault> {
    static REGISTERED: OnceLock<bool> = OnceLock::new();
    // SAFETY: the handle of this process's own module, which is never unloaded.
    let instance = unsafe { GetModuleHandleW(None) }
        .map(HINSTANCE::from)
        .map_err(|_| Fault::Open)?;
    let registered = REGISTERED.get_or_init(|| {
        let class = WNDCLASSEXW {
            cbSize: u32::try_from(size_of::<WNDCLASSEXW>()).unwrap_or(0),
            lpfnWndProc: Some(procedure),
            hInstance: instance,
            lpszClassName: CLASS,
            ..Default::default()
        };
        // SAFETY: a complete class description; Windows copies it.
        unsafe { RegisterClassExW(&raw const class) != 0 }
    });
    registered.then_some(instance).ok_or(Fault::Open)
}

unsafe extern "system" fn procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_ERASEBKGND => {
            // SAFETY: Windows hands the device context to paint in `wparam`.
            unsafe { paint(window, HDC(with_address(wparam.0))) };
            LRESULT(1)
        }
        WM_DISPLAYCHANGE | WM_DPICHANGED => {
            // Every mark hears the same change; the event loop reads the monitors and ignores a
            // change it has already followed.
            // SAFETY: posts a plain message to this thread's own queue.
            let _ = unsafe {
                PostThreadMessageW(GetCurrentThreadId(), DISPLAYS_CHANGED, WPARAM(0), LPARAM(0))
            };
            LRESULT(0)
        }
        // SAFETY: the unchanged arguments of the message being handled.
        _ => unsafe { DefWindowProcW(window, message, wparam, lparam) },
    }
}

const fn with_address(address: usize) -> *mut c_void {
    std::ptr::with_exposed_provenance_mut(address)
}

/// Fills the window with its colour; its region leaves only the border.
///
/// # Safety
/// `context` is a device context of `window`, a window of this thread.
unsafe fn paint(window: HWND, context: HDC) {
    let mut area = RECT::default();
    // SAFETY: as above; `area` is a live local and the brush is freed after its only use.
    unsafe {
        let colour = u32::try_from(GetWindowLongPtrW(window, GWLP_USERDATA)).unwrap_or(0);
        let brush = CreateSolidBrush(COLORREF(colour));
        if GetClientRect(window, &raw mut area).is_ok() {
            FillRect(context, &raw const area, brush);
        }
        let _ = DeleteObject(brush.into());
    }
}
