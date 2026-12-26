//! `displays()`: every monitor in physical pixels, with its effective DPI over 96 as `scale`.
//! Windows desktop coordinates are physical pixels on every monitor, so `bounds` never divides
//! by the scale.

use omo_computer_core::listing::Rect;
use omo_computer_core::results::DisplayInfo;

/// The DPI Windows calls 100 % (`USER_DEFAULT_SCREEN_DPI`).
pub const BASE_DPI: u32 = 96;

/// A rectangle in physical (device) pixels of the virtual screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct PhysRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl PhysRect {
    #[must_use]
    pub const fn right(&self) -> i32 {
        self.x.saturating_add(self.width)
    }

    #[must_use]
    pub const fn bottom(&self) -> i32 {
        self.y.saturating_add(self.height)
    }

    /// This rectangle shrunk by `by` pixels on every side (never below zero).
    #[must_use]
    pub fn inset(&self, by: i32) -> Self {
        Self {
            x: self.x + by,
            y: self.y + by,
            width: (self.width - 2 * by).max(0),
            height: (self.height - 2 * by).max(0),
        }
    }

    /// The smallest rectangle covering every one of `rects`.
    #[must_use]
    pub fn bounding(rects: &[Self]) -> Self {
        let Some(first) = rects.first() else {
            return Self::default();
        };
        let (mut left, mut top, mut right, mut bottom) =
            (first.x, first.y, first.right(), first.bottom());
        for rect in rects {
            left = left.min(rect.x);
            top = top.min(rect.y);
            right = right.max(rect.right());
            bottom = bottom.max(rect.bottom());
        }
        Self {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
        }
    }

    #[must_use]
    pub fn to_rect(&self) -> Rect {
        Rect {
            x: f64::from(self.x),
            y: f64::from(self.y),
            width: f64::from(self.width),
            height: f64::from(self.height),
        }
    }
}

/// One monitor as `EnumDisplayMonitors` reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Monitor {
    /// `MONITORINFOEXW.szDevice`, e.g. `\\.\DISPLAY1`; the display id on the wire.
    pub device_name: String,
    /// The `HMONITOR`.
    pub handle: isize,
    pub bounds: PhysRect,
    pub primary: bool,
    /// `GetDpiForMonitor(MDT_EFFECTIVE_DPI)`.
    pub dpi: u32,
}

impl Monitor {
    /// The per-monitor scale: effective DPI over 96.
    #[must_use]
    pub fn scale(&self) -> f64 {
        f64::from(self.dpi) / f64::from(BASE_DPI)
    }

    #[must_use]
    pub fn info(&self) -> DisplayInfo {
        DisplayInfo {
            id: self.device_name.clone(),
            bounds: self.bounds.to_rect(),
            scale: self.scale(),
            primary: self.primary,
            truncated: None,
        }
    }
}

#[cfg(windows)]
pub(crate) use os::{enumerate, PhysicalPixels};

#[cfg(windows)]
mod os {
    use super::{Monitor, PhysRect};
    use omo_computer_core::backend::Refusal;
    use omo_computer_core::error::EngineCode;
    use windows::core::BOOL;
    use windows::Win32::Foundation::{LPARAM, RECT};
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW,
    };
    use windows::Win32::UI::HiDpi::{
        GetDpiForMonitor, SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT,
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, MDT_EFFECTIVE_DPI,
    };
    use windows::Win32::UI::WindowsAndMessaging::MONITORINFOF_PRIMARY;

    impl From<RECT> for PhysRect {
        fn from(rect: RECT) -> Self {
            Self {
                x: rect.left,
                y: rect.top,
                width: rect.right - rect.left,
                height: rect.bottom - rect.top,
            }
        }
    }

    /// While it lives, this thread reads and draws in physical pixels, whatever DPI awareness the
    /// process was started with.
    pub(crate) struct PhysicalPixels {
        previous: DPI_AWARENESS_CONTEXT,
    }

    impl PhysicalPixels {
        /// `None` when Windows refuses the context, so coordinates could be scaled.
        pub(crate) fn enter() -> Option<Self> {
            // SAFETY: a per-thread setting without pointers; null means it was refused.
            let previous =
                unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
            (!previous.0.is_null()).then_some(Self { previous })
        }
    }

    impl Drop for PhysicalPixels {
        fn drop(&mut self) {
            // SAFETY: the context this thread had before; the raw handle keeps the guard, and so
            // this call, on that thread.
            unsafe { SetThreadDpiAwarenessContext(self.previous) };
        }
    }

    unsafe extern "system" fn collect(
        monitor: HMONITOR,
        _dc: HDC,
        _clip: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        // SAFETY: `data` is the address of the Vec `enumerate` passes, alive for the call.
        let handles = unsafe {
            &mut *std::ptr::with_exposed_provenance_mut::<Vec<HMONITOR>>(data.0.cast_unsigned())
        };
        handles.push(monitor);
        BOOL(1)
    }

    /// Every monitor of the session, in enumeration order.
    ///
    /// # Errors
    /// `CaptureFailed` when Windows does not enumerate them in physical pixels.
    pub(crate) fn enumerate() -> Result<Vec<Monitor>, Refusal> {
        const UNREADABLE: Refusal = Refusal::bare(EngineCode::CaptureFailed);
        let _physical = PhysicalPixels::enter().ok_or(UNREADABLE)?;
        let mut handles: Vec<HMONITOR> = Vec::new();
        let data = LPARAM((&raw mut handles).expose_provenance().cast_signed());
        // SAFETY: the callback only pushes into `handles`, which outlives the call.
        if !unsafe { EnumDisplayMonitors(None, None, Some(collect), data) }.as_bool() {
            return Err(UNREADABLE);
        }
        // A monitor unplugged since the enumeration has no facts to read and is left out.
        Ok(handles.into_iter().filter_map(read).collect())
    }

    fn read(handle: HMONITOR) -> Option<Monitor> {
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = u32::try_from(std::mem::size_of::<MONITORINFOEXW>()).ok()?;
        // SAFETY: `info` is a MONITORINFOEXW and says so in cbSize.
        if !unsafe { GetMonitorInfoW(handle, (&raw mut info).cast()) }.as_bool() {
            return None;
        }
        let (mut dpi, mut dpi_y) = (0u32, 0u32);
        // SAFETY: out-parameters.
        unsafe { GetDpiForMonitor(handle, MDT_EFFECTIVE_DPI, &raw mut dpi, &raw mut dpi_y) }
            .ok()?;
        let name = info.szDevice.split(|unit| *unit == 0).next()?;
        Some(Monitor {
            device_name: String::from_utf16_lossy(name),
            handle: handle.0.expose_provenance().cast_signed(),
            bounds: info.monitorInfo.rcMonitor.into(),
            primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
            dpi,
        })
    }
}
