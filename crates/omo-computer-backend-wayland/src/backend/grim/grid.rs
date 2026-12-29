//! One pixel grid for a sway capture. xdg-output rounds logical sizes to integers,
//! so the scale inferred from width cannot recover the native height (or vice versa).
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::EngineCode;
use omo_computer_core::frame::{Composite, MAX_COMPOSITE_PIXELS};
use omo_computer_core::listing::Rect;

const FAILED: Refusal = Refusal::bare(EngineCode::CaptureFailed);

pub(super) struct Grid {
    origin: (f64, f64),
    logical: (f64, f64),
    pixels: (u32, u32),
}

impl Grid {
    pub fn new(bounds: &Rect, pixels: (u32, u32)) -> Self {
        Self {
            origin: (bounds.x, bounds.y),
            logical: (bounds.width, bounds.height),
            pixels,
        }
    }

    // Multiply before dividing: an exact half-pixel shared by adjacent outputs must
    // not be nudged to opposite sides by pre-rounded scale factors.
    fn edge(at: f64, origin: f64, length: f64, pixels: u32) -> BackendResult<u32> {
        let value = ((at - origin) * f64::from(pixels) / length).round();
        if !(0.0..=f64::from(u32::MAX)).contains(&value) {
            return Err(FAILED);
        }
        Ok(value as u32)
    }

    pub fn rect(&self, bounds: &Rect) -> BackendResult<(u32, u32, u32, u32)> {
        let x = |v| Self::edge(v, self.origin.0, self.logical.0, self.pixels.0);
        let y = |v| Self::edge(v, self.origin.1, self.logical.1, self.pixels.1);
        let left = x(bounds.x)?;
        let top = y(bounds.y)?;
        let right = x(bounds.x + bounds.width)?;
        let bottom = y(bounds.y + bounds.height)?;
        if right <= left || bottom <= top {
            return Err(FAILED);
        }
        Ok((left, top, right - left, bottom - top))
    }

    /// The highest-density output supplies the actual native pitch on each axis.
    /// Publish exactly the same integer rectangles we use to place the images.
    pub fn layout(mut self, plan: &mut Composite) -> BackendResult<Self> {
        for region in &plan.regions {
            self.origin.0 = self.origin.0.min(region.logical.x);
            self.origin.1 = self.origin.1.min(region.logical.y);
        }
        let mut size = (0, 0);
        for region in &mut plan.regions {
            let (x, y, w, h) = self.rect(&region.logical)?;
            region.pixel = Rect {
                x: x.into(),
                y: y.into(),
                width: w.into(),
                height: h.into(),
            };
            size.0 = size.0.max(x + w);
            size.1 = size.1.max(y + h);
        }
        if u64::from(size.0) * u64::from(size.1) > MAX_COMPOSITE_PIXELS {
            return Err(FAILED);
        }
        (plan.width, plan.height) = size;
        Ok(self)
    }
}
