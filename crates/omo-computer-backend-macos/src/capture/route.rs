//! The capture route ladder. A window is read through SkyLight first when its symbols resolved,
//! and through the persistent ScreenCaptureKit helper after an error or a fully transparent
//! frame. SkyLight draws no pointer, so a frame with the pointer takes the helper. A window on
//! another Space is read through SkyLight or not at all.

use image::RgbaImage;
use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Placement;

use super::exclusion::{self, UNTRUSTED};
use super::helper::{FilterKind, HelperRequest, ShotTarget};
use super::pixels::{decode_png, from_raw, fully_transparent};
use super::seam::CaptureOs;
use super::types::CaptureFault;

/// Which route produced the last model frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureRouteTaken {
    Helper,
    SkyLight,
}

/// The window a still is asked of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowShot {
    pub number: u32,
    pub placement: Placement,
    pub cursor: bool,
}

/// The routes one window still may take.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WindowRoute {
    SkyLightThenHelper,
    SkyLightOnly,
    HelperOnly,
    /// Another Space without SkyLight: nothing is captured.
    Refused,
}

const fn plan(skylight: bool, shot: WindowShot) -> WindowRoute {
    match (shot.placement, skylight, shot.cursor) {
        // The pointer is on the Space being shown, never over this window, so asking for it
        // changes nothing here.
        (Placement::Other, true, _) => WindowRoute::SkyLightOnly,
        (Placement::Other, false, _) => WindowRoute::Refused,
        (Placement::Current | Placement::Unknown, true, false) => WindowRoute::SkyLightThenHelper,
        (Placement::Current | Placement::Unknown, true, true)
        | (Placement::Current | Placement::Unknown, false, _) => WindowRoute::HelperOnly,
    }
}

/// A window on another Space that SkyLight could not read: it needs its Space shown.
const OTHER_DESKTOP: Refusal = Refusal::new(EngineCode::CaptureUnavailable, Reason::OtherDesktop);

/// The refusal a capture fault reads as.
#[must_use]
pub const fn refusal(fault: CaptureFault) -> Refusal {
    match fault {
        CaptureFault::NullFrame => Refusal::new(EngineCode::CaptureFailed, Reason::NullFrame),
        CaptureFault::Timeout => Refusal::new(EngineCode::CaptureFailed, Reason::Timeout),
        CaptureFault::Denied => Refusal::bare(EngineCode::PermissionDenied),
        CaptureFault::HelperGone => Refusal::bare(EngineCode::CaptureFailed),
        CaptureFault::Protocol => UNTRUSTED,
    }
}

/// One window's own pixels.
///
/// # Errors
/// `CaptureUnavailable{other_desktop}` for a window on another Space that SkyLight cannot read,
/// or the helper's refusal when no route yields a trusted frame.
pub fn window_still(
    os: &mut dyn CaptureOs,
    id: u64,
    shot: WindowShot,
) -> Result<(RgbaImage, CaptureRouteTaken), Refusal> {
    let skylight = |image| (image, CaptureRouteTaken::SkyLight);
    match plan(os.skylight().is_some(), shot) {
        WindowRoute::SkyLightThenHelper => match skylight_still(os, shot.number) {
            Some(image) => Ok(skylight(image)),
            None => helper_window(os, id, shot),
        },
        WindowRoute::SkyLightOnly => skylight_still(os, shot.number)
            .map(skylight)
            .ok_or(OTHER_DESKTOP),
        WindowRoute::HelperOnly => helper_window(os, id, shot),
        WindowRoute::Refused => Err(OTHER_DESKTOP),
    }
}

/// SkyLight's frame of the window; `None` for a fault or a frame with nothing drawn.
fn skylight_still(os: &mut dyn CaptureOs, number: u32) -> Option<RgbaImage> {
    os.skylight()
        .and_then(|route| route.capture_window(number).ok())
        .and_then(from_raw)
        .filter(|image| !fully_transparent(image))
}

fn helper_window(
    os: &mut dyn CaptureOs,
    id: u64,
    shot: WindowShot,
) -> Result<(RgbaImage, CaptureRouteTaken), Refusal> {
    let target = ShotTarget::Window {
        window: shot.number,
    };
    let image = helper_still(os, id, target, shot.cursor, &[], FilterKind::Window)?;
    Ok((image, CaptureRouteTaken::Helper))
}

/// One display with `exclude` removed.
///
/// # Errors
/// The helper's refusal, or [`UNTRUSTED`] when the exclusions are not proven.
pub fn display_still(
    os: &mut dyn CaptureOs,
    id: u64,
    display: u32,
    cursor: bool,
    exclude: &[u32],
) -> Result<RgbaImage, Refusal> {
    let target = ShotTarget::Display { display };
    helper_still(os, id, target, cursor, exclude, FilterKind::Display)
}

fn helper_still(
    os: &mut dyn CaptureOs,
    id: u64,
    target: ShotTarget,
    cursor: bool,
    exclude: &[u32],
    expected: FilterKind,
) -> Result<RgbaImage, Refusal> {
    let request = HelperRequest::Screenshot {
        id,
        target,
        cursor,
        exclude: exclude.to_vec(),
    };
    let frame = os
        .helper()
        .and_then(|helper| helper.call(&request))
        .map_err(refusal)?;
    exclusion::prove(&frame.reply, expected, exclude)?;
    let image = decode_png(&frame.png).map_err(refusal)?;
    if image.width() == 0 || fully_transparent(&image) {
        return Err(Refusal::new(EngineCode::CaptureFailed, Reason::BlackFrame));
    }
    Ok(image)
}
