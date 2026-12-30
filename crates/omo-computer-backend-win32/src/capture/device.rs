//! The Direct3D device WGC draws with, kept between captures. A driver update or a GPU reset
//! removes a device for good and shows up as any of the capture faults, so a device is kept only
//! after a capture it served (`specs/tla/computer-windows-capture-lifecycle.tla.ts`).

use super::types::CaptureFault;

/// The device of the last capture, when that capture was served.
pub(super) struct DeviceSlot<D>(Option<D>);

impl<D> Default for DeviceSlot<D> {
    fn default() -> Self {
        Self(None)
    }
}

impl<D> DeviceSlot<D> {
    /// Runs one capture attempt on the held device, creating it when there is none.
    ///
    /// # Errors
    /// The fault of `create` or of `attempt`.
    pub(super) fn run<T>(
        &mut self,
        create: impl FnOnce() -> Result<D, CaptureFault>,
        attempt: impl FnOnce(&D) -> Result<T, CaptureFault>,
    ) -> Result<T, CaptureFault> {
        let device = match self.0.take() {
            Some(device) => device,
            None => create()?,
        };
        let frame = attempt(&device)?;
        self.0 = Some(device);
        Ok(frame)
    }
}
