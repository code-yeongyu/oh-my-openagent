//! The monitors as Windows lists them, in physical pixels for a per-monitor-aware thread.

use windows::core::BOOL;
use windows::Win32::Foundation::{LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};

use crate::presence::mark::{Fault, Monitor};

/// Every monitor, sorted so two reads of the same layout are equal.
pub fn read() -> Result<Vec<Monitor>, Fault> {
    let mut handles: Vec<HMONITOR> = Vec::new();
    // SAFETY: `collect` runs only inside this call, with the vector it is handed here.
    let listed = unsafe {
        EnumDisplayMonitors(
            None,
            None,
            Some(collect),
            LPARAM((&raw mut handles).expose_provenance().cast_signed()),
        )
    };
    if !listed.as_bool() {
        return Err(Fault::Monitors);
    }
    let mut monitors = handles
        .into_iter()
        .map(|handle| measure(handle).ok_or(Fault::Monitors))
        .collect::<Result<Vec<_>, _>>()?;
    monitors.sort_unstable();
    Ok(monitors)
}

fn measure(monitor: HMONITOR) -> Option<Monitor> {
    let mut info = MONITORINFO {
        cbSize: u32::try_from(size_of::<MONITORINFO>()).ok()?,
        ..Default::default()
    };
    let (mut dpi, mut dpi_y) = (0_u32, 0_u32);
    // SAFETY: live locals the calls write; Win32 validates the handle.
    unsafe {
        if !GetMonitorInfoW(monitor, &raw mut info).as_bool() {
            return None;
        }
        GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &raw mut dpi, &raw mut dpi_y).ok()?;
    }
    let area = info.rcMonitor;
    Some(Monitor {
        left: area.left,
        top: area.top,
        width: area.right - area.left,
        height: area.bottom - area.top,
        dpi: i32::try_from(dpi).ok()?,
    })
}

unsafe extern "system" fn collect(monitor: HMONITOR, _: HDC, _: *mut RECT, list: LPARAM) -> BOOL {
    let list = std::ptr::with_exposed_provenance_mut::<Vec<HMONITOR>>(list.0.cast_unsigned());
    // SAFETY: `list` is the vector `read` passed to the enumeration that is running now.
    unsafe { (*list).push(monitor) };
    BOOL(1)
}
