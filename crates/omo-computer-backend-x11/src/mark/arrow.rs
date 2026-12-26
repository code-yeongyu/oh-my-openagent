//! The arrow of the shared cursor look, as the pixel rows it covers.

/// The path of `cursor-look.json` in points, moved so the hotspot is the origin.
const PATH: [(f64, f64); 7] = [
    (0.0, 0.0),
    (0.0, 17.5),
    (4.6, 13.3),
    (7.7, 20.3),
    (10.6, 19.0),
    (7.5, 12.1),
    (13.8, 12.1),
];
const WIDTH: f64 = 13.8;
const HEIGHT: f64 = 20.3;

/// One horizontal run of covered pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Run {
    pub x: i16,
    pub y: i16,
    pub width: u16,
}

fn inside(x: f64, y: f64) -> bool {
    let mut odd = false;
    let mut from = PATH[PATH.len() - 1];
    for to in PATH {
        if (from.1 > y) != (to.1 > y)
            && x < (to.0 - from.0) * (y - from.1) / (to.1 - from.1) + from.0
        {
            odd = !odd;
        }
        from = to;
    }
    odd
}

/// The size of the arrow at `scale`, in pixels.
#[must_use]
pub fn size(scale: f64) -> (u16, u16) {
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let pixels = |points: f64| ((points * scale).ceil() as u16).max(1);
    (pixels(WIDTH), pixels(HEIGHT))
}

/// The covered pixels of the arrow at `scale`, row by row.
#[must_use]
pub fn runs(scale: f64) -> Vec<Run> {
    let (width, height) = size(scale);
    let at = |pixel: u16| (f64::from(pixel) + 0.5) / scale;
    let mut runs: Vec<Run> = Vec::new();
    for y in 0..height {
        let mut open = false;
        for x in 0..width {
            let covered = inside(at(x), at(y));
            match (covered, open, runs.last_mut()) {
                (true, true, Some(run)) => run.width += 1,
                (true, _, _) => runs.push(Run {
                    x: i16::try_from(x).unwrap_or(i16::MAX),
                    y: i16::try_from(y).unwrap_or(i16::MAX),
                    width: 1,
                }),
                (false, _, _) => {}
            }
            open = covered;
        }
    }
    runs
}
