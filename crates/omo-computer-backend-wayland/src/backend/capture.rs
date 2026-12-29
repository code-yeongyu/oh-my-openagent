//! Both capture paths lower the presence border and reject pictures still showing it.

use std::io::Cursor;
use std::io::Write as _;

use image::{ImageFormat, RgbaImage};
use omo_computer_core::backend::{BackendResult, CaptureOptions, FrameBytes, Refusal, Target};
use omo_computer_core::capabilities::CaptureRoute;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::observation::{CursorMode, ImageMime};

use super::{grim, Seat, Service};
use crate::portal::Failure;
use crate::portal::Portal;
use crate::screens::Screens;
use crate::screens::COLOUR;

const UNSUPPORTED: Refusal =
    Refusal::new(EngineCode::CaptureUnavailable, Reason::CaptureUnsupported);

pub fn capture(
    seat: &mut Seat,
    target: &Target,
    options: &CaptureOptions,
) -> BackendResult<FrameBytes> {
    let screens = &seat.screens;
    match &mut seat.service {
        Service::Portal(portal) => portal_capture(screens, portal, target, options),
        Service::Sway(native) => {
            if !native.grim {
                return Err(UNSUPPORTED);
            }
            let displays = screens.displays();
            let (frame, marked) = without_border(screens, || {
                grim::capture(
                    native.runner.as_mut(),
                    native.ipc.as_ref(),
                    &displays,
                    target,
                    options,
                )
            })?;
            let frame = frame?;
            encode(
                &frame.image,
                marked,
                frame.route,
                frame.occluders_visible,
                frame.cursor,
            )
        }
    }
}
fn without_border<T>(screens: &Screens, take: impl FnOnce() -> T) -> BackendResult<(T, bool)> {
    let marked = screens
        .lower()
        .ok_or(Refusal::bare(EngineCode::CaptureFailed))?;
    let picture = take();
    if marked && !screens.raise() {
        let _ = writeln!(
            std::io::stderr(),
            "omo-computer-backend-wayland: the border did not come back"
        );
    }
    Ok((picture, marked))
}
fn portal_capture(
    screens: &Screens,
    portal: &Portal,
    target: &Target,
    options: &CaptureOptions,
) -> BackendResult<FrameBytes> {
    let whole = match target {
        Target::Desktop => true,
        // The picture is of every display at once.
        Target::Display(id) => {
            let displays = screens.displays();
            matches!(displays.as_slice(), [only] if only.id == *id)
        }
        Target::Window(_) => false,
    };
    if !whole || options.region.is_some() || !portal.offers().screenshot {
        return Err(UNSUPPORTED);
    }
    if options.crosshair.is_some() {
        return Err(Refusal::new(
            EngineCode::InvalidCoordinateFrame,
            Reason::PixelsOnly,
        ));
    }
    let failed = Refusal::bare(EngineCode::CaptureFailed);
    let (picture, marked) = without_border(screens, || portal.screenshot())?;
    let denied = Refusal::bare(EngineCode::PermissionDenied);
    let bytes = picture.map_err(|failure| match failure {
        Failure::Cancelled => denied,
        Failure::Unanswered => Refusal::new(EngineCode::PermissionDenied, Reason::PromptPending),
        // The stop chord.
        Failure::Interrupted => Refusal::bare(EngineCode::UserIntervened),
        Failure::Failed(why) => {
            let _ = writeln!(std::io::stderr(), "omo-computer-backend-wayland: {why}");
            failed.clone()
        }
    })?;
    let image = image::load_from_memory(&bytes).map_err(|_| failed.clone())?;
    let image = image.into_rgba8();
    encode(
        &image,
        marked,
        CaptureRoute::ScreenshotPortal,
        true,
        CursorMode::Os,
    )
}
pub(super) fn png(image: &RgbaImage) -> BackendResult<Vec<u8>> {
    let mut bytes = Cursor::new(Vec::new());
    image
        .write_to(&mut bytes, ImageFormat::Png)
        .map_err(|_| Refusal::bare(EngineCode::CaptureFailed))?;
    Ok(bytes.into_inner())
}
fn encode(
    image: &RgbaImage,
    marked: bool,
    route: CaptureRoute,
    occluders: bool,
    cursor: CursorMode,
) -> BackendResult<FrameBytes> {
    if marked && shows_border(image) {
        // Taking the border down does not say when the last picture with it is gone.
        return Err(Refusal::new(
            EngineCode::CaptureFailed,
            Reason::UntrustedPixels,
        ));
    }
    Ok(FrameBytes {
        width: image.width(),
        height: image.height(),
        mime: ImageMime::Png,
        bytes: png(image)?,
        route: Some(route),
        occluders_visible: Some(occluders),
        cursor: Some(cursor),
    })
}

/// Whether most of an edge of the picture has the border's colour.
fn shows_border(image: &RgbaImage) -> bool {
    let [_, red, green, blue] = COLOUR.to_be_bytes();
    let (width, height) = image.dimensions();
    if width == 0 || height == 0 {
        return false;
    }
    let ours = |x, y| image.get_pixel(x, y).0[..3] == [red, green, blue];
    let most = |hits: usize, of: u32| hits * 2 > usize::try_from(of).unwrap_or(usize::MAX);
    let row = |y| most((0..width).filter(|&x| ours(x, y)).count(), width);
    let column = |x| most((0..height).filter(|&y| ours(x, y)).count(), height);
    row(0) || row(height - 1) || column(0) || column(width - 1)
}
