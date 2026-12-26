//! The window the live legs capture: four coloured quadrants at a known place on the screen.

use omo_computer_core::backend::Target;
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, GetDC, GetPixel, ReleaseDC,
    UpdateWindow, PAINTSTRUCT,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, PeekMessageW, RegisterClassW,
    ShowWindow, MSG, PM_REMOVE, SW_SHOWNOACTIVATE, WINDOW_EX_STYLE, WM_PAINT, WNDCLASSW,
    WS_EX_TOPMOST, WS_POPUP,
};

use crate::front::composed;
use crate::uncovered::uncover;

const CLASS: PCWSTR = w!("omo-capture-marker");
pub const LEFT: i32 = 80;
pub const TOP: i32 = 80;
pub const WIDTH: i32 = 160;
pub const HEIGHT: i32 = 96;
/// The RGB colour of each quadrant, row by row.
pub const QUADRANTS: [[u8; 3]; 4] = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];

unsafe extern "system" fn paint(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message != WM_PAINT {
        // SAFETY: forwards exactly what Windows passed in.
        return unsafe { DefWindowProcW(window, message, wparam, lparam) };
    }
    let mut state = PAINTSTRUCT::default();
    // SAFETY: a paint cycle of the window being painted; every brush is deleted after its use.
    unsafe {
        let dc = BeginPaint(window, &raw mut state);
        for (index, [red, green, blue]) in (0i32..).zip(QUADRANTS) {
            let left = index % 2 * WIDTH / 2;
            let top = index / 2 * HEIGHT / 2;
            let quadrant = RECT {
                left,
                top,
                right: left + WIDTH / 2,
                bottom: top + HEIGHT / 2,
            };
            let brush = CreateSolidBrush(COLORREF(u32::from_le_bytes([red, green, blue, 0])));
            FillRect(dc, &raw const quadrant, brush);
            let _ = DeleteObject(brush.into());
        }
        let _ = EndPaint(window, &raw const state);
    }
    LRESULT(0)
}

/// The centre of each quadrant, from the marker's top left corner.
pub fn centres() -> [(i32, i32); 4] {
    [0, 1, 2, 3].map(|index| {
        (
            index % 2 * WIDTH / 2 + WIDTH / 4,
            index / 2 * HEIGHT / 2 + HEIGHT / 4,
        )
    })
}

/// Whether the screen shows the marker, read off it and not through a capture route.
fn is_shown() -> bool {
    // SAFETY: the screen's context, read and released here.
    let seen = unsafe {
        let screen = GetDC(None);
        let seen = centres().map(|(x, y)| GetPixel(screen, LEFT + x, TOP + y));
        ReleaseDC(None, screen);
        seen
    };
    let rgb = |COLORREF(colour)| {
        let [red, green, blue, _] = u32::to_le_bytes(colour);
        [red, green, blue]
    };
    seen.map(rgb) == QUADRANTS
}

/// Registers the marker's window class, once per process.
pub fn register() {
    // SAFETY: a private class whose procedure is above.
    unsafe {
        let class = WNDCLASSW {
            lpfnWndProc: Some(paint),
            hInstance: GetModuleHandleW(None).expect("this module").into(),
            lpszClassName: CLASS,
            ..Default::default()
        };
        assert_ne!(RegisterClassW(&raw const class), 0, "marker class");
    }
}

/// A four-colour topmost window that never takes the foreground.
pub struct Marker(pub HWND);

impl Marker {
    /// Shows a marker with `style` beside `WS_EX_TOPMOST`.
    pub fn open(style: WINDOW_EX_STYLE) -> Self {
        // SAFETY: one window of the registered class, owned by this thread until Drop. The thread
        // works in physical pixels from here on.
        unsafe {
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let window = CreateWindowExW(
                style | WS_EX_TOPMOST,
                CLASS,
                w!("omo capture marker"),
                WS_POPUP,
                LEFT,
                TOP,
                WIDTH,
                HEIGHT,
                None,
                None,
                Some(GetModuleHandleW(None).expect("this module").into()),
                None,
            )
            .expect("marker window");
            let marker = Self(window);
            let _ = ShowWindow(window, SW_SHOWNOACTIVATE);
            assert!(UpdateWindow(window).as_bool(), "marker paint");
            marker.settle();
            if let Err(why) = uncover(window, is_shown) {
                panic!("UNMEASURED: the marker is {why}");
            }
            marker
        }
    }

    /// Answers what Windows sent the window and waits for the compositor to show it.
    pub fn settle(&self) {
        let mut message = MSG::default();
        // SAFETY: drains this thread's own queue.
        unsafe {
            while PeekMessageW(&raw mut message, Some(self.0), 0, 0, PM_REMOVE).as_bool() {
                DispatchMessageW(&raw const message);
            }
        }
        composed();
    }

    pub fn id(&self) -> isize {
        self.0 .0.expose_provenance().cast_signed()
    }

    pub fn target(&self) -> Target {
        Target::Window(self.id().to_string())
    }
}

impl Drop for Marker {
    fn drop(&mut self) {
        // SAFETY: created by this thread.
        unsafe { DestroyWindow(self.0) }.expect("marker window closes");
    }
}
