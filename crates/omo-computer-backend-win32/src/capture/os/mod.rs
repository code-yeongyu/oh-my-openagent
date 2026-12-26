//! The Windows side of [`CaptureOs`]: WGC ([`wgc`]), the GDI floors ([`gdi`]), the window facts
//! and the session.

mod gdi;
pub(crate) mod integrity;
mod wgc;

use omo_computer_core::backend::Refusal;
use omo_computer_core::session_state::{Tristate, UnknownLiteral};
use windows::core::{factory, PWSTR};
use windows::Graphics::Capture::{GraphicsCaptureItem, GraphicsCaptureSession};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DWMWINDOWATTRIBUTE,
};
use windows::Win32::Graphics::Gdi::HMONITOR;
use windows::Win32::System::RemoteDesktop::{
    ProcessIdToSessionId, WTSActive, WTSConnectState, WTSFreeMemory, WTSQuerySessionInformationW,
    WTS_CONNECTSTATE_CLASS, WTS_CURRENT_SESSION,
};
use windows::Win32::System::Threading::GetCurrentProcessId;
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsHungAppWindow, IsIconic};

use super::device::DeviceSlot;
use super::seam::CaptureOs;
use super::session::SessionCondition;
use super::types::{CaptureFault, RawFrame, WindowFacts};
use crate::displays::{self, Monitor, PhysRect, PhysicalPixels};

/// The live Windows capture seam.
#[derive(Default)]
pub struct Os {
    device: DeviceSlot<wgc::Device>,
}

fn window(handle: isize) -> HWND {
    HWND(std::ptr::with_exposed_provenance_mut(
        handle.cast_unsigned(),
    ))
}

/// A DWM window attribute, or `None` when DWM does not answer it for this window.
fn attribute<T: Copy + Default>(window: HWND, attribute: DWMWINDOWATTRIBUTE) -> Option<T> {
    let mut value = T::default();
    let size = u32::try_from(std::mem::size_of::<T>()).ok()?;
    // SAFETY: `value` is a writable buffer of exactly `size` bytes; callers name the plain C type
    // DWM documents for `attribute`.
    unsafe { DwmGetWindowAttribute(window, attribute, (&raw mut value).cast(), size) }.ok()?;
    Some(value)
}

fn frame_bounds(window: HWND) -> Option<PhysRect> {
    attribute::<RECT>(window, DWMWA_EXTENDED_FRAME_BOUNDS).map(PhysRect::from)
}

pub(crate) fn session_active() -> Tristate {
    let mut buffer = PWSTR::null();
    let mut bytes = 0u32;
    // SAFETY: both are out-parameters; the buffer is freed below.
    let read = unsafe {
        WTSQuerySessionInformationW(
            None,
            WTS_CURRENT_SESSION,
            WTSConnectState,
            &raw mut buffer,
            &raw mut bytes,
        )
    };
    if read.is_err() || buffer.is_null() {
        return Tristate::Unknown(UnknownLiteral::Unknown);
    }
    let size = std::mem::size_of::<WTS_CONNECTSTATE_CLASS>();
    let state = usize::try_from(bytes)
        .is_ok_and(|bytes| bytes >= size)
        // SAFETY: WTSConnectState fills the buffer with one WTS_CONNECTSTATE_CLASS, and its
        // length was just checked.
        .then(|| unsafe { buffer.0.cast::<WTS_CONNECTSTATE_CLASS>().read_unaligned() });
    // SAFETY: allocated by WTSQuerySessionInformationW and not used again.
    unsafe { WTSFreeMemory(buffer.0.cast()) };
    state.map_or(Tristate::Unknown(UnknownLiteral::Unknown), |state| {
        Tristate::Known(state == WTSActive)
    })
}

/// `None` once the window is gone.
pub(crate) fn facts(window: HWND) -> Option<WindowFacts> {
    let elevated = integrity::elevated(window)?;
    Some(WindowFacts {
        // SAFETY: IsIconic accepts any window handle value.
        iconic: unsafe { IsIconic(window) }.as_bool(),
        cloaked: attribute::<u32>(window, DWMWA_CLOAKED).is_some_and(|cloak| cloak != 0),
        // SAFETY: IsHungAppWindow accepts any window handle value.
        hung: unsafe { IsHungAppWindow(window) }.as_bool(),
        frame_bounds: frame_bounds(window)?,
        elevated,
    })
}

impl CaptureOs for Os {
    fn session_id(&self) -> u32 {
        let mut session = 0;
        // SAFETY: an out-parameter for the current process.
        match unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &raw mut session) } {
            Ok(()) => session,
            Err(_) => 0,
        }
    }

    fn wgc_supported(&mut self) -> bool {
        GraphicsCaptureSession::IsSupported().unwrap_or(false)
    }

    fn session(&mut self) -> SessionCondition {
        SessionCondition {
            session_active: session_active(),
            // Windows announces display power changes and answers no query for the current state.
            ..SessionCondition::UNKNOWN
        }
    }

    fn monitors(&mut self) -> Result<Vec<Monitor>, Refusal> {
        displays::enumerate()
    }

    fn window(&mut self, handle: isize) -> Option<WindowFacts> {
        facts(window(handle))
    }

    fn wgc_window(&mut self, handle: isize, cursor: bool) -> Result<RawFrame, CaptureFault> {
        let window = window(handle);
        let origin = frame_bounds(window).ok_or(CaptureFault::ItemUnavailable)?;
        // SAFETY: CreateForWindow checks the handle and answers an error for a dead window.
        let item = interop()
            .and_then(|interop| unsafe { interop.CreateForWindow(window) })
            .map_err(|_| CaptureFault::ItemUnavailable)?;
        self.wgc(&item, origin, cursor)
    }

    fn wgc_monitor(&mut self, monitor: &Monitor, cursor: bool) -> Result<RawFrame, CaptureFault> {
        let handle = HMONITOR(std::ptr::with_exposed_provenance_mut(
            monitor.handle.cast_unsigned(),
        ));
        // SAFETY: CreateForMonitor checks the handle and answers an error for a gone monitor.
        let item = interop()
            .and_then(|interop| unsafe { interop.CreateForMonitor(handle) })
            .map_err(|_| CaptureFault::ItemUnavailable)?;
        self.wgc(&item, monitor.bounds, cursor)
    }

    fn print_window(&mut self, handle: isize, cursor: bool) -> Result<RawFrame, CaptureFault> {
        let window = window(handle);
        let _physical = PhysicalPixels::enter().ok_or(CaptureFault::NullFrame)?;
        let mut rect = RECT::default();
        // SAFETY: an out-parameter; a dead window answers an error.
        unsafe { GetWindowRect(window, &raw mut rect) }.map_err(|_| CaptureFault::NullFrame)?;
        gdi::print_window(window, rect.into(), cursor)
    }

    fn bitblt_monitor(
        &mut self,
        monitor: &Monitor,
        cursor: bool,
    ) -> Result<RawFrame, CaptureFault> {
        let _physical = PhysicalPixels::enter().ok_or(CaptureFault::NullFrame)?;
        gdi::bitblt(monitor.bounds, cursor)
    }
}

fn interop() -> windows::core::Result<IGraphicsCaptureItemInterop> {
    factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
}

impl Os {
    fn wgc(
        &mut self,
        item: &GraphicsCaptureItem,
        origin: PhysRect,
        cursor: bool,
    ) -> Result<RawFrame, CaptureFault> {
        self.device.run(wgc::Device::create, |device| {
            wgc::still(device, item, origin, cursor)
        })
    }
}
