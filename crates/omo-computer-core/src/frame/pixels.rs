use crate::params::Point;

/// The gray of the crosshair a capture draws.
pub const CROSSHAIR_GRAY: u8 = 0x80;
const ARM: i64 = 8;

/// Writes an opaque gray crosshair in frame pixels, clipped to the frame.
pub fn draw_crosshair(
    at: Point,
    (width, height): (u32, u32),
    mut put_pixel: impl FnMut(u32, u32, [u8; 4]),
) {
    if !at.x.is_finite() || !at.y.is_finite() {
        return;
    }
    let (x, y) = (at.x.round() as i64, at.y.round() as i64);
    let gray = [CROSSHAIR_GRAY, CROSSHAIR_GRAY, CROSSHAIR_GRAY, u8::MAX];
    for offset in -ARM..=ARM {
        for (px, py) in [(x.saturating_add(offset), y), (x, y.saturating_add(offset))] {
            if let (Ok(px), Ok(py)) = (u32::try_from(px), u32::try_from(py)) {
                if px < width && py < height {
                    put_pixel(px, py, gray);
                }
            }
        }
    }
}

use crate::listing::Rect;
pub fn round_px(value: f64) -> i64 {
    value.round() as i64
}

pub fn round_size(value: f64) -> u32 {
    u32::try_from(round_px(value)).unwrap_or(0)
}

/// Crops the frame to `region` (desktop logical coordinates) given the frame's logical
/// origin and scale.
pub fn crop_pixels(
    (w, h): (u32, u32),
    region: &Rect,
    origin: &Rect,
    scale: f64,
) -> Option<(u32, u32, u32, u32)> {
    let x = round_px((region.x - origin.x) * scale);
    let y = round_px((region.y - origin.y) * scale);
    let (width, height) = (
        round_size(region.width * scale),
        round_size(region.height * scale),
    );
    let (Ok(x), Ok(y)) = (u32::try_from(x), u32::try_from(y)) else {
        return None;
    };
    let fits = width > 0
        && height > 0
        && u64::from(x) + u64::from(width) <= u64::from(w)
        && u64::from(y) + u64::from(height) <= u64::from(h);
    if !fits {
        return None;
    }
    Some((x, y, width, height))
}
