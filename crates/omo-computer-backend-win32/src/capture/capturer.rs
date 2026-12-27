//! The Windows capture entry point the backend delegates `displays()`, `capture()` and the
//! capture half of `capabilities()` to.

use omo_computer_core::backend::{
    refusing_capabilities, BackendResult, CaptureOptions, FrameBytes, Refusal, Target,
};
use omo_computer_core::capabilities::{
    Availability, Capabilities, CaptureCapability, CaptureRoute,
};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::frame::DisplaySelector;
use omo_computer_core::listing::Rect;
use omo_computer_core::observation::{CursorMode, ImageMime};
use omo_computer_core::results::DisplayInfo;

use super::pixels::{crop, draw_crosshair, encode_png};
use super::seam::CaptureOs;
use super::types::RawFrame;
use super::{display, window};
use crate::displays::{Monitor, PhysRect};

/// The engine runs in Session 0 (a service): there is no desktop to capture.
const SESSION0: Refusal = Refusal::new(EngineCode::PermissionDenied, Reason::NotInteractive);

/// Capture over one OS seam.
pub struct Capturer<O> {
    os: O,
    interactive: bool,
    /// `GraphicsCaptureSession::IsSupported`, read once: it cannot change while the engine runs.
    wgc: bool,
}

impl<O: CaptureOs> Capturer<O> {
    pub fn new(mut os: O) -> Self {
        let interactive = os.session_id() != 0;
        let wgc = interactive && os.wgc_supported();
        Self {
            os,
            interactive,
            wgc,
        }
    }

    pub const fn os(&self) -> &O {
        &self.os
    }

    /// What capture provides; every other capability stays refused, text recognition included.
    #[must_use]
    pub fn capabilities(&self) -> Capabilities {
        let reason = (!self.interactive).then(|| Reason::NotInteractive.wire().to_owned());
        let route = if self.wgc {
            CaptureRoute::Wgc
        } else {
            CaptureRoute::PrintWindow
        };
        Capabilities {
            capture: CaptureCapability {
                available: self.interactive,
                reason: reason.clone(),
                route: self.interactive.then_some(route),
            },
            window_capture: Availability {
                available: self.interactive,
                reason,
            },
            ..refusing_capabilities()
        }
    }

    /// # Errors
    /// `PermissionDenied{not_interactive}` in Session 0, or an unreadable monitor list.
    pub fn displays(&mut self) -> BackendResult<Vec<DisplayInfo>> {
        if !self.interactive {
            return Err(SESSION0);
        }
        Ok(self.os.monitors()?.iter().map(Monitor::info).collect())
    }

    /// One still of `target`. `region` and `crosshair` are in the frame's own pixels.
    ///
    /// # Errors
    /// `PermissionDenied{not_interactive}` in Session 0, `WindowNotFound`, `InvalidTarget` for an
    /// unknown display, `CaptureUnavailable{minimized|other_desktop|elevated_target}` or
    /// `CaptureFailed{black_frame|null_frame|timeout}`.
    pub fn capture(
        &mut self,
        target: &Target,
        options: &CaptureOptions,
    ) -> BackendResult<FrameBytes> {
        if !self.interactive {
            return Err(SESSION0);
        }
        let dark = self.os.session().is_dark();
        let (os, wgc, cursor) = (&mut self.os, self.wgc, options.cursor);
        let (route, mut frame) = match target {
            Target::Window(id) => window::capture(os, wgc, id, cursor, dark)?,
            Target::Display(id) => {
                display::capture(os, wgc, &DisplaySelector::Id(id.clone()), cursor, dark)?
            }
            Target::Desktop => display::capture(os, wgc, &DisplaySelector::All, cursor, dark)?,
        };
        if let Some(region) = &options.region {
            frame = crop_region(&frame, region)?;
        }
        if let Some(at) = options.crosshair {
            draw_crosshair(&mut frame.bgra, frame.width, frame.height, at.x, at.y);
        }
        let bytes = encode_png(frame.width, frame.height, &frame.bgra)
            .map_err(|_| Refusal::bare(EngineCode::CaptureFailed))?;
        Ok(FrameBytes {
            width: frame.width,
            height: frame.height,
            mime: ImageMime::Png,
            bytes,
            route: Some(route),
            occluders_visible: None,
            cursor: Some(if cursor {
                CursorMode::Os
            } else {
                CursorMode::None
            }),
        })
    }
}

fn crop_region(frame: &RawFrame, region: &Rect) -> BackendResult<RawFrame> {
    // A float cast saturates, so an absurd region stays an area outside the frame.
    #[allow(clippy::cast_possible_truncation)]
    let px = |value: f64| value.round() as i32;
    let area = PhysRect {
        x: frame.origin.x.saturating_add(px(region.x)),
        y: frame.origin.y.saturating_add(px(region.y)),
        width: px(region.width),
        height: px(region.height),
    };
    crop(frame, &area).ok_or(Refusal::bare(EngineCode::InvalidTarget))
}
