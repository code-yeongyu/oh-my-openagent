//! Frames of the primary monitor, and the pointer and window calls the presence leg makes.

use std::path::Path;
use std::process::Command;

use windows::core::w;
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::Graphics::Dwm::DwmFlush;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, CAPTUREBLT, DIB_RGB_COLORS, SRCCOPY,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEINPUT,
    MOUSE_EVENT_FLAGS,
};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowExW, GetClassNameW, GetCursorPos, GetSystemMetrics, SetCursorPos, WindowFromPoint,
    SM_CXSCREEN, SM_CYSCREEN,
};

pub type Rgb = [u8; 3];

/// Left, top, right and bottom in physical pixels.
#[derive(Clone, Copy)]
pub struct Area(pub usize, pub usize, pub usize, pub usize);

pub struct Frame {
    width: usize,
    height: usize,
    bgra: Vec<u8>,
}

impl Frame {
    /// How many pixels of `area` have `colour`, give or take 2 per channel.
    pub fn count(&self, area: Area, colour: Rgb) -> usize {
        let Area(left, top, right, bottom) = area;
        let near = |pixel: &[u8; 4]| {
            let seen = [pixel[2], pixel[1], pixel[0]];
            seen.iter().zip(colour).all(|(a, b)| a.abs_diff(b) <= 2)
        };
        self.bgra
            .chunks_exact(self.width * 4)
            .skip(top)
            .take(bottom - top)
            .flat_map(|row| row[left * 4..right * 4].as_chunks::<4>().0)
            .filter(|pixel| near(pixel))
            .count()
    }

    /// The same count over the whole frame except `area`.
    pub fn count_outside(&self, area: Area, colour: Rgb) -> usize {
        self.count(Area(0, 0, self.width, self.height), colour) - self.count(area, colour)
    }
}

fn monitor_size() -> (i32, i32) {
    // SAFETY: reads two system metrics.
    unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) }
}

/// The primary monitor through GDI, layered windows included.
pub fn gdi() -> Frame {
    let (width, height) = monitor_size();
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: u32::try_from(size_of::<BITMAPINFOHEADER>()).expect("header size"),
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            ..Default::default()
        },
        ..Default::default()
    };
    let (columns, rows) = (
        width.unsigned_abs() as usize,
        height.unsigned_abs() as usize,
    );
    let mut bgra = vec![0_u8; columns * rows * 4];
    // SAFETY: every handle is made, used and freed here, and `bgra` holds the whole frame.
    let lines = unsafe {
        let screen = GetDC(None);
        let memory = CreateCompatibleDC(Some(screen));
        let bitmap = CreateCompatibleBitmap(screen, width, height);
        let before = SelectObject(memory, bitmap.into());
        let copied = BitBlt(
            memory,
            0,
            0,
            width,
            height,
            Some(screen),
            0,
            0,
            SRCCOPY | CAPTUREBLT,
        );
        SelectObject(memory, before);
        let lines = GetDIBits(
            memory,
            bitmap,
            0,
            height.unsigned_abs(),
            Some(bgra.as_mut_ptr().cast()),
            &raw mut info,
            DIB_RGB_COLORS,
        );
        let _ = DeleteObject(bitmap.into());
        let _ = DeleteDC(memory);
        ReleaseDC(None, screen);
        copied.expect("copying the monitor");
        lines
    };
    assert_eq!(lines, height, "the whole frame was read");
    Frame {
        width: columns,
        height: rows,
        bgra,
    }
}

/// The primary monitor through Windows.Graphics.Capture, or why the host gave no frame.
pub fn wgc(tool: &Path, raw: &Path) -> Result<Frame, String> {
    let output = Command::new(tool)
        .arg(raw)
        .output()
        .expect("the WGC tool runs");
    let said = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if said.contains("\"error\"") {
        return Err(said);
    }
    let bgra = std::fs::read(raw).expect("the WGC frame");
    let (width, height) = monitor_size();
    let (width, height) = (
        width.unsigned_abs() as usize,
        height.unsigned_abs() as usize,
    );
    assert_eq!(
        bgra.len(),
        width * height * 4,
        "a whole monitor frame: {said}"
    );
    Ok(Frame {
        width,
        height,
        bgra,
    })
}

/// Waits for the compositor to present once.
pub fn composed() {
    // SAFETY: blocks until the next present.
    unsafe { DwmFlush() }.expect("the compositor presents");
}

/// The presence windows on this desktop, top to bottom.
pub fn marks() -> Vec<HWND> {
    let mut found = Vec::new();
    // SAFETY: walks the top-level windows of one class; Win32 validates the previous handle.
    while let Ok(next) =
        unsafe { FindWindowExW(None, found.last().copied(), w!("OmoComputerPresence"), None) }
    {
        found.push(next);
    }
    found
}

/// The class of the window a press at this point would reach.
pub fn window_at((x, y): (i32, i32)) -> String {
    // SAFETY: a hit test.
    class_of(unsafe { WindowFromPoint(POINT { x, y }) })
}

pub fn class_of(window: HWND) -> String {
    let mut name = [0_u16; 128];
    // SAFETY: a read into a live local; Win32 validates the handle.
    let length = unsafe { GetClassNameW(window, &mut name) };
    String::from_utf16_lossy(&name[..usize::try_from(length).expect("class name length")])
}

pub fn click(x: i32, y: i32) {
    let button = |flags: MOUSE_EVENT_FLAGS| INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dwFlags: flags,
                ..Default::default()
            },
        },
    };
    let press = [button(MOUSEEVENTF_LEFTDOWN), button(MOUSEEVENTF_LEFTUP)];
    let mut at = POINT::default();
    // SAFETY: `at` and `press` are live locals and the size is that of one INPUT.
    let sent = unsafe {
        SetCursorPos(x, y).expect("the pointer moves");
        GetCursorPos(&raw mut at).expect("the pointer reads");
        SendInput(
            &press,
            i32::try_from(size_of::<INPUT>()).expect("input size"),
        )
    };
    assert_eq!((at.x, at.y), (x, y), "the pointer is where the press goes");
    assert_eq!(sent, 2, "both button events were injected");
}
