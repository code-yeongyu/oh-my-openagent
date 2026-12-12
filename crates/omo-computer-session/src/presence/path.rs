//! The agent cursor's path (design C5): one cubic Bezier from where the cursor is to a report's
//! point. A fresh path bows off its chord to the left of travel, by an amount the motion table
//! sets; a retarget mid-glide starts along the velocity the cursor already has, so the turn has no
//! corner. Every control point stays on the display, and a cubic never leaves the hull of its
//! control points, so no drawn frame leaves the display either.

use super::units::{PixelPoint, PixelRect, Pixels};

/// A velocity in backing pixels per millisecond, `[x, y]`.
pub type Velocity = [f64; 2];

/// A cubic with both inner control points lifted by `h` peaks `3/4 h` off its chord.
const PEAK_PER_LIFT: f64 = 0.75;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Curve {
    pub from: PixelPoint,
    pub first: PixelPoint,
    pub second: PixelPoint,
    pub to: PixelPoint,
}

impl Curve {
    /// A path from rest: the inner control points sit at a third and two thirds of the chord,
    /// both lifted so the arc peaks `bend` off the chord.
    #[must_use]
    pub fn arc(from: PixelPoint, to: PixelPoint, bend: Pixels, bounds: PixelRect) -> Self {
        let lift = bend.0 / PEAK_PER_LIFT;
        let (first, second) = (from.toward(to, 1.0 / 3.0), from.toward(to, 2.0 / 3.0));
        let fits = |h: f64| {
            let lifted = (offset(from, to, first, h), offset(from, to, second, h));
            (bounds.contains(lifted.0) && bounds.contains(lifted.1)).then_some(lifted)
        };
        let (first, second) = fits(lift).or_else(|| fits(-lift)).unwrap_or((first, second));
        Self { from, first, second, to }
    }

    /// A path that leaves `from` at `velocity` when its progress starts at slope 1 over
    /// `duration_ms`: the first control point is `velocity * duration / 3` ahead, pulled back
    /// onto the display if it would leave it. The second is the fresh arc's.
    #[must_use]
    pub fn launched(
        from: PixelPoint,
        velocity: Velocity,
        duration_ms: f64,
        to: PixelPoint,
        bend: Pixels,
        bounds: PixelRect,
    ) -> Self {
        let ahead = PixelPoint { x: from.x + velocity[0] * duration_ms / 3.0, y: from.y + velocity[1] * duration_ms / 3.0 };
        let first = from.toward(ahead, bounds.reach(from, ahead));
        Self { first, ..Self::arc(from, to, bend, bounds) }
    }

    /// The point at curve parameter `s` in `0..=1`.
    #[must_use]
    pub fn point(&self, s: f64) -> PixelPoint {
        let r = 1.0 - s;
        let (a, b, c, d) = (r * r * r, 3.0 * r * r * s, 3.0 * r * s * s, s * s * s);
        PixelPoint {
            x: a * self.from.x + b * self.first.x + c * self.second.x + d * self.to.x,
            y: a * self.from.y + b * self.first.y + c * self.second.y + d * self.to.y,
        }
    }

    /// `d point / d s` at `s`, in backing pixels per unit of the parameter.
    #[must_use]
    pub fn derivative(&self, s: f64) -> Velocity {
        let r = 1.0 - s;
        let (a, b, c) = (3.0 * r * r, 6.0 * r * s, 3.0 * s * s);
        let axis = |p0: f64, p1: f64, p2: f64, p3: f64| a * (p1 - p0) + b * (p2 - p1) + c * (p3 - p2);
        [
            axis(self.from.x, self.first.x, self.second.x, self.to.x),
            axis(self.from.y, self.first.y, self.second.y, self.to.y),
        ]
    }
}

/// `point` moved `h` along the left normal of travel from `from` to `to` (screen up for a
/// rightward move, since y grows down). A zero-length chord has no normal and moves nothing.
fn offset(from: PixelPoint, to: PixelPoint, point: PixelPoint, h: f64) -> PixelPoint {
    let length = from.distance(to).0;
    if length == 0.0 {
        return point;
    }
    let (nx, ny) = ((to.y - from.y) / length, (from.x - to.x) / length);
    PixelPoint { x: point.x + nx * h, y: point.y + ny * h }
}
