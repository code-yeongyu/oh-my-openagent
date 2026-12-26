//! The window ladder. WGC serves a window first. `PrintWindow` is the floor of an ordinary
//! window: cropped to the visible frame, and refused when it comes back near black. An elevated
//! window has no floor, because `PrintWindow` cannot draw across the integrity boundary.

use omo_computer_core::backend::Refusal;
use omo_computer_core::capabilities::CaptureRoute;
use omo_computer_core::error::{EngineCode, Reason};

use super::pixels::{crop, is_blank, is_near_black};
use super::seam::CaptureOs;
use super::types::{failed, refusal, unavailable, CaptureFault, RawFrame, WindowFacts};

/// An elevated window WGC cannot serve: nothing else may capture it.
const ELEVATED: Refusal = unavailable(Reason::ElevatedTarget);
const MISSING: Refusal = Refusal::bare(EngineCode::WindowNotFound);

pub(super) fn capture<O: CaptureOs>(
    os: &mut O,
    wgc: bool,
    id: &str,
    cursor: bool,
    dark: bool,
) -> Result<(CaptureRoute, RawFrame), Refusal> {
    // The wire id of a window is its HWND in decimal.
    let hwnd: isize = id.parse().map_err(|_| MISSING)?;
    let facts = os.window(hwnd).ok_or(MISSING)?;
    if facts.iconic {
        return Err(unavailable(Reason::Minimized));
    }
    if facts.cloaked {
        return Err(unavailable(Reason::OtherDesktop));
    }
    if facts.elevated {
        return elevated(os, wgc, hwnd, cursor, dark);
    }
    if wgc {
        match os.wgc_window(hwnd, cursor) {
            Ok(frame) if !is_blank(&frame.bgra) => return wgc_frame(frame, dark),
            Ok(_) | Err(CaptureFault::ItemUnavailable | CaptureFault::NullFrame) => {}
            Err(fault @ CaptureFault::Timeout) => return Err(refusal(fault, dark)),
        }
    }
    floor(os, hwnd, &facts, cursor, dark)
}

fn floor<O: CaptureOs>(
    os: &mut O,
    hwnd: isize,
    facts: &WindowFacts,
    cursor: bool,
    dark: bool,
) -> Result<(CaptureRoute, RawFrame), Refusal> {
    if facts.hung {
        return Err(failed(Reason::Timeout));
    }
    let frame = os
        .print_window(hwnd, cursor)
        .map_err(|fault| refusal(fault, dark))?;
    // PrintWindow draws the invisible resize border too; the outermost visible pixel is blended.
    let frame = crop(&frame, &facts.frame_bounds.inset(1)).ok_or(failed(Reason::NullFrame))?;
    if is_near_black(&frame.bgra) {
        return Err(failed(Reason::BlackFrame));
    }
    Ok((CaptureRoute::PrintWindow, frame))
}

/// WGC only, with one more WGC frame after a blank one. The session cause names a missing frame
/// before elevation does.
fn elevated<O: CaptureOs>(
    os: &mut O,
    wgc: bool,
    hwnd: isize,
    cursor: bool,
    dark: bool,
) -> Result<(CaptureRoute, RawFrame), Refusal> {
    if !wgc {
        return Err(ELEVATED);
    }
    for _ in 0..2 {
        match os.wgc_window(hwnd, cursor) {
            Ok(frame) if !is_blank(&frame.bgra) => return wgc_frame(frame, dark),
            Ok(_) => {}
            Err(fault @ CaptureFault::Timeout) => return Err(refusal(fault, dark)),
            Err(fault @ (CaptureFault::ItemUnavailable | CaptureFault::NullFrame)) => {
                return Err(if dark { refusal(fault, dark) } else { ELEVATED });
            }
        }
    }
    Err(if dark {
        failed(Reason::BlackFrame)
    } else {
        ELEVATED
    })
}

fn wgc_frame(frame: RawFrame, dark: bool) -> Result<(CaptureRoute, RawFrame), Refusal> {
    if dark && is_near_black(&frame.bgra) {
        return Err(failed(Reason::BlackFrame));
    }
    Ok((CaptureRoute::Wgc, frame))
}
