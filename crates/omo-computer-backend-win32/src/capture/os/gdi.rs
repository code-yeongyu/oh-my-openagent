//! The GDI floors: `PrintWindow(PW_RENDERFULLCONTENT)` of one window and `BitBlt` of one display,
//! with the OS pointer drawn at its physical position when the frame carries it.

use std::ffi::c_void;

use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS,
    HBITMAP, HDC, HGDIOBJ, SRCCOPY,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::{
    DrawIconEx, GetCursorInfo, GetIconInfo, CURSORINFO, CURSOR_SHOWING, DI_NORMAL, ICONINFO,
};

use crate::capture::types::{CaptureFault, RawFrame};
use crate::displays::PhysRect;

/// `PW_RENDERFULLCONTENT`: include what the window draws through DirectComposition.
const PW_RENDERFULLCONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);

/// The device context of the whole screen.
struct Screen(HDC);

impl Screen {
    fn open() -> Option<Self> {
        // SAFETY: a null window asks for the screen; released in Drop.
        let dc = unsafe { GetDC(None) };
        (!dc.is_invalid()).then_some(Self(dc))
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        // SAFETY: opened by GetDC(None) on this thread.
        unsafe { ReleaseDC(None, self.0) };
    }
}

/// A memory device context with a top-down BGRA bitmap selected into it.
struct Canvas {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    bits: *const u8,
    area: PhysRect,
}

impl Canvas {
    fn new(screen: &Screen, area: PhysRect) -> Option<Self> {
        if area.width <= 0 || area.height <= 0 {
            return None;
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: u32::try_from(std::mem::size_of::<BITMAPINFOHEADER>()).ok()?,
                biWidth: area.width,
                biHeight: -area.height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut c_void = std::ptr::null_mut();
        // SAFETY: `info` describes a 32-bit bitmap of the checked size and `bits` is an
        // out-parameter. The context is deleted on the failure path and in Drop.
        unsafe {
            let dc = CreateCompatibleDC(Some(screen.0));
            if dc.is_invalid() {
                return None;
            }
            match CreateDIBSection(
                Some(dc),
                &raw const info,
                DIB_RGB_COLORS,
                &raw mut bits,
                None,
                0,
            ) {
                Ok(bitmap) if !bits.is_null() => Some(Self {
                    dc,
                    bitmap,
                    previous: SelectObject(dc, bitmap.into()),
                    bits: bits.cast(),
                    area,
                }),
                Ok(_) | Err(_) => {
                    let _ = DeleteDC(dc);
                    None
                }
            }
        }
    }

    /// The finished pixels.
    fn frame(self, cursor: bool) -> Option<RawFrame> {
        if cursor {
            // SAFETY: `dc` is live until Drop.
            unsafe { draw_cursor(self.dc, self.area) };
        }
        let width = u32::try_from(self.area.width).ok()?;
        let height = u32::try_from(self.area.height).ok()?;
        let len = usize::try_from(u64::from(width) * u64::from(height) * 4).ok()?;
        // SAFETY: GdiFlush finishes the batched drawing; the bitmap holds `len` bytes, since a
        // 32-bit row needs no padding, and lives until Drop.
        let bgra = unsafe {
            GdiFlush().ok().ok()?;
            std::slice::from_raw_parts(self.bits, len).to_vec()
        };
        Some(RawFrame {
            width,
            height,
            bgra,
            origin: self.area,
        })
    }
}

impl Drop for Canvas {
    fn drop(&mut self) {
        // SAFETY: made in `new`; the bitmap is deselected before it is deleted.
        unsafe {
            SelectObject(self.dc, self.previous);
            let _ = DeleteObject(self.bitmap.into());
            let _ = DeleteDC(self.dc);
        }
    }
}

/// The whole rectangle `area` of `window`.
pub(super) fn print_window(
    window: HWND,
    area: PhysRect,
    cursor: bool,
) -> Result<RawFrame, CaptureFault> {
    draw(area, cursor, |canvas, _| {
        // SAFETY: `canvas` is live for the call; a dead window answers false.
        unsafe { PrintWindow(window, canvas, PW_RENDERFULLCONTENT) }.as_bool()
    })
}

/// The screen pixels of `area`.
pub(super) fn bitblt(area: PhysRect, cursor: bool) -> Result<RawFrame, CaptureFault> {
    draw(area, cursor, |canvas, screen| {
        // SAFETY: both contexts are live for the call.
        unsafe {
            BitBlt(
                canvas,
                0,
                0,
                area.width,
                area.height,
                Some(screen),
                area.x,
                area.y,
                SRCCOPY | CAPTUREBLT,
            )
        }
        .is_ok()
    })
}

fn draw(
    area: PhysRect,
    cursor: bool,
    paint: impl FnOnce(HDC, HDC) -> bool,
) -> Result<RawFrame, CaptureFault> {
    let screen = Screen::open().ok_or(CaptureFault::NullFrame)?;
    let canvas = Canvas::new(&screen, area).ok_or(CaptureFault::NullFrame)?;
    if !paint(canvas.dc, screen.0) {
        return Err(CaptureFault::NullFrame);
    }
    canvas.frame(cursor).ok_or(CaptureFault::NullFrame)
}

/// Draws the OS pointer where it is on the screen; a hidden or unreadable pointer draws nothing.
///
/// # Safety
/// `dc` is a live memory device context.
unsafe fn draw_cursor(dc: HDC, area: PhysRect) {
    let mut info = CURSORINFO {
        cbSize: u32::try_from(std::mem::size_of::<CURSORINFO>()).unwrap_or(0),
        ..Default::default()
    };
    // SAFETY: `info` carries its size.
    if unsafe { GetCursorInfo(&raw mut info) }.is_err() || info.flags.0 & CURSOR_SHOWING.0 == 0 {
        return;
    }
    let mut icon = ICONINFO::default();
    // SAFETY: an out-parameter; the two bitmaps it returns are deleted below.
    if unsafe { GetIconInfo(info.hCursor.into(), &raw mut icon) }.is_err() {
        return;
    }
    let x = info.ptScreenPos.x - area.x - i32::try_from(icon.xHotspot).unwrap_or(0);
    let y = info.ptScreenPos.y - area.y - i32::try_from(icon.yHotspot).unwrap_or(0);
    // SAFETY: `dc` is live by contract; the bitmaps came from GetIconInfo and a null one is fine
    // to pass to DeleteObject.
    unsafe {
        let _ = DrawIconEx(dc, x, y, info.hCursor.into(), 0, 0, 0, None, DI_NORMAL);
        let _ = DeleteObject(icon.hbmMask.into());
        let _ = DeleteObject(icon.hbmColor.into());
    }
}
