//! The pixels of a frame made to fit its caller: scaled to the caps, and JPEG when the PNG is over
//! the byte budget. The frame's size is what clicks are read in, so scaling happens before the
//! frame is recorded.

use std::io::Cursor;

use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat};
use omo_computer_core::backend::{FrameBytes, Refusal};
use omo_computer_core::error::EngineCode;
use omo_computer_core::frame::Reencode;
use omo_computer_core::requests::ScaleCaps;

/// A cap of zero pixels.
const NO_SIZE: Refusal = Refusal::bare(EngineCode::InvalidTarget);
const UNREADABLE: Refusal = Refusal::bare(EngineCode::CaptureFailed);

/// The size of `width x height` under `caps`: never larger, the proportions kept.
fn capped((width, height): (u32, u32), caps: &ScaleCaps) -> Result<(u32, u32), Refusal> {
    if caps.max_width == Some(0) || caps.max_height == Some(0) {
        return Err(NO_SIZE);
    }
    let ratio =
        |cap: Option<u32>, size: u32| cap.map_or(1.0, |cap| f64::from(cap) / f64::from(size));
    let scale = ratio(caps.max_width, width)
        .min(ratio(caps.max_height, height))
        .min(1.0);
    // A size times at most 1 stays a `u32`.
    let scaled = |size: u32| ((f64::from(size) * scale).round() as u32).max(1);
    Ok((scaled(width), scaled(height)))
}

fn decoded(png: &[u8]) -> image::ImageResult<DynamicImage> {
    image::load_from_memory_with_format(png, ImageFormat::Png)
}

/// `frame` scaled to fit `caps`; one that already fits keeps its bytes.
///
/// # Errors
/// `InvalidTarget` for a cap of zero, `CaptureFailed` for pixels that cannot be read.
pub(super) fn fit(frame: FrameBytes, caps: &ScaleCaps) -> Result<FrameBytes, Refusal> {
    let (width, height) = capped((frame.width, frame.height), caps)?;
    if (width, height) == (frame.width, frame.height) {
        return Ok(frame);
    }
    let mut png = Vec::new();
    decoded(&frame.bytes)
        .and_then(|pixels| {
            pixels
                .resize_exact(width, height, FilterType::Triangle)
                .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
        })
        .map_err(|error| {
            omo_computer_core::log::line(format_args!(
                "omo-computer-engine: frame not scaled: {error}"
            ));
            UNREADABLE
        })?;
    Ok(FrameBytes {
        width,
        height,
        bytes: png,
        ..frame
    })
}

/// The ladder's JPEG step.
pub(super) struct Jpeg;

impl Reencode for Jpeg {
    fn jpeg(&self, png: &[u8], quality: u8) -> Option<Vec<u8>> {
        let mut jpeg = Vec::new();
        let encoded = decoded(png).and_then(|pixels| {
            JpegEncoder::new_with_quality(&mut jpeg, quality).encode_image(&pixels.to_rgb8())
        });
        match encoded {
            Ok(()) => Some(jpeg),
            Err(error) => {
                omo_computer_core::log::line(format_args!(
                    "omo-computer-engine: frame not encoded as JPEG: {error}"
                ));
                None
            }
        }
    }
}
