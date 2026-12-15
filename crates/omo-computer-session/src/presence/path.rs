//! Spatial part of a glide. The time curve controls progress along the chord.

use super::{MotionTable, PixelPoint, Plan, Points};

/// Signed backing pixels per millisecond.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub(super) struct Velocity {
    x: f64,
    y: f64,
}

impl Plan {
    /// The quadratic's middle control has weight 1/2 at the peak. Lift it by
    /// twice the desired bend along the left normal (screen y grows down).
    fn control(&self) -> PixelPoint {
        let middle = self.from.toward(self.to, 0.5);
        let length = self.from.distance(self.to).0;
        if length <= 0.0 {
            return middle;
        }
        let table = MotionTable::shipped();
        let cap = self.scale.to_pixels(Points(table.bend_max_pt));
        let lift = 2.0 * table.bend_ratio.min(cap.0 / length);
        let offset = |amount: f64| PixelPoint {
            x: middle.x + (self.to.y - self.from.y) * amount,
            y: middle.y - (self.to.x - self.from.x) * amount,
        };
        // The curve stays in the hull of its controls. Flip at an edge;
        // use the chord if neither side fits.
        for amount in [lift, -lift] {
            let point = offset(amount);
            if self.bounds.is_none_or(|bounds| bounds.contains(point)) {
                return point;
            }
        }
        middle
    }

    /// The starting control follows the incoming tangent. Limit its *travel*
    /// rather than clipping velocity at the join. For available flight time L,
    /// f(t) = t / (1 + (t/L)^4)^(1/4) stays below L. The fourth power
    /// keeps the first few frames close to linear before the turn.
    fn moving_start(&self, elapsed: f64) -> (PixelPoint, Velocity) {
        let v = self.incoming;
        let speed = v.x.hypot(v.y);
        if speed <= 0.0 {
            return (self.from, v);
        }
        let table = MotionTable::shipped();
        let cap = self.scale.to_pixels(Points(table.bend_max_pt)).0;
        let distance = self.from.distance(self.to).0;
        // Give the moving control the same headroom as the arc control (twice
        // the peak bend), but at most half a short chord. Even when the new
        // target is the current position, allow one pixel to brake.
        let mut limit = (distance * 0.5).min(2.0 * cap).max(1.0) / speed;
        if let Some(bounds) = self.bounds {
            let reach = |p: f64, rate: f64, min: f64, max: f64| {
                if rate > 0.0 {
                    (max - p) / rate
                } else if rate < 0.0 {
                    (min - p) / rate
                } else {
                    f64::INFINITY
                }
            };
            limit = limit
                .min(reach(self.from.x, v.x, bounds.min.x, bounds.max.x))
                .min(reach(self.from.y, v.y, bounds.min.y, bounds.max.y));
        }
        if limit <= 0.0 {
            return (self.from, Velocity::default());
        }
        let ratio = elapsed / limit;
        let factor = (ratio * ratio).hypot(1.0).sqrt().recip();
        let point = PixelPoint {
            x: self.from.x + v.x * elapsed * factor,
            y: self.from.y + v.y * elapsed * factor,
        };
        let rate = factor.powi(5);
        (
            point,
            Velocity {
                x: v.x * rate,
                y: v.y * rate,
            },
        )
    }

    pub(super) fn arc(&self, elapsed: f64, duration: f64) -> (PixelPoint, Velocity) {
        let (progress, slope) = MotionTable::shipped().progress(elapsed / duration);
        let (start, velocity) = self.moving_start(elapsed);
        let control = self.control();
        let a = start.toward(control, progress);
        let b = control.toward(self.to, progress);
        // Differentiate the quadratic, including its moving start control.
        let weight = (1.0 - progress) * (1.0 - progress);
        let rate = 2.0 * slope / duration;
        let tangent = Velocity {
            x: weight * velocity.x + rate * (b.x - a.x),
            y: weight * velocity.y + rate * (b.y - a.y),
        };
        (a.toward(b, progress), tangent)
    }
}
