//! The display ladder: WGC per monitor, `BitBlt` per monitor as the floor, joined in physical
//! pixels. The displays shown are the ones core's `composite` plans, because the session maps
//! frame points through that same plan: a display dropped by one side only would shift every
//! click on the others.

use omo_computer_core::backend::Refusal;
use omo_computer_core::capabilities::CaptureRoute;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::frame::{composite, DisplaySelector};

use super::pixels::{is_near_black, join};
use super::seam::CaptureOs;
use super::types::{failed, refusal, CaptureFault, RawFrame};
use crate::displays::Monitor;

pub(super) fn capture<O: CaptureOs>(
    os: &mut O,
    wgc: bool,
    selector: &DisplaySelector,
    cursor: bool,
    dark: bool,
) -> Result<(CaptureRoute, RawFrame), Refusal> {
    let monitors = os.monitors()?;
    let infos: Vec<_> = monitors.iter().map(Monitor::info).collect();
    let plan = composite(&infos, selector, None).ok_or(Refusal::bare(EngineCode::InvalidTarget))?;
    let shown = monitors.iter().filter(|monitor| {
        plan.shown
            .iter()
            .any(|display| display.id == monitor.device_name)
    });
    let mut frames = Vec::with_capacity(plan.shown.len());
    let mut route = CaptureRoute::Wgc;
    for monitor in shown {
        let served = if wgc {
            os.wgc_monitor(monitor, cursor)
        } else {
            Err(CaptureFault::ItemUnavailable)
        };
        let frame = match served {
            Ok(frame) => frame,
            Err(fault @ CaptureFault::Timeout) => return Err(refusal(fault, dark)),
            Err(CaptureFault::ItemUnavailable | CaptureFault::NullFrame) => {
                route = CaptureRoute::Composite;
                os.bitblt_monitor(monitor, cursor)
                    .map_err(|fault| refusal(fault, dark))?
            }
        };
        frames.push(frame);
    }
    let frame = join(frames).ok_or(failed(Reason::NullFrame))?;
    if dark && is_near_black(&frame.bgra) {
        return Err(failed(Reason::BlackFrame));
    }
    Ok((route, frame))
}
