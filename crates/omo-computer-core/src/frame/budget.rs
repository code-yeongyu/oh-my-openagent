//! The frame byte ladder: inline PNG, then inline JPEG, then the full PNG as an artifact.
//! Caps only tighten the inline budget per call.

/// The local inline budget (bytes of the encoded image).
pub const INLINE_BUDGET_BYTES: u64 = 5_000_000;
/// What an object reply carries beside the text of its image.
const REPLY_ENVELOPE_BYTES: u32 = 8 * 1024;

/// The most image bytes a reply line of `max_response_bytes` holds as base64.
#[must_use]
pub const fn reply_budget(max_response_bytes: u32) -> u64 {
    (max_response_bytes.saturating_sub(REPLY_ENVELOPE_BYTES) / 4 * 3) as u64
}

/// The JPEG quality of the ladder's second step.
pub const JPEG_QUALITY: u8 = 70;

/// How a frame's bytes travel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Delivery {
    InlinePng(Vec<u8>),
    InlineJpeg(Vec<u8>),
    /// Over the inline budget at every step: the full PNG is written as an artifact.
    Artifact(Vec<u8>),
}

/// The JPEG step of the ladder.
pub trait Reencode {
    /// The PNG re-encoded as JPEG at `quality`, or `None` when no encoder is present.
    fn jpeg(&self, png: &[u8], quality: u8) -> Option<Vec<u8>>;
}

/// A host without a JPEG encoder: the ladder goes from PNG to the artifact.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoJpeg;

impl Reencode for NoJpeg {
    fn jpeg(&self, _png: &[u8], _quality: u8) -> Option<Vec<u8>> {
        None
    }
}

fn fits(bytes: &[u8], budget: u64) -> bool {
    u64::try_from(bytes.len()).is_ok_and(|len| len <= budget)
}

/// The first ladder step that fits `budget`.
#[must_use]
pub fn ladder(png: Vec<u8>, budget: u64, encoder: &dyn Reencode) -> Delivery {
    if fits(&png, budget) {
        return Delivery::InlinePng(png);
    }
    match encoder.jpeg(&png, JPEG_QUALITY) {
        Some(jpeg) if fits(&jpeg, budget) => Delivery::InlineJpeg(jpeg),
        _ => Delivery::Artifact(png),
    }
}
