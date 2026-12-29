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
