//! The accessibility writes, on the elements an [`super::AxReader`] gave a handle to.

use super::AxHandle;
use crate::backend::{BackendResult, Delivered, Semantic};

/// Acts on one element without the pointer, the keyboard or the focus. Neither method falls back to
/// another kind of input, and neither says what the element shows afterwards: the session reads that.
pub trait AxActor {
    /// # Errors
    /// `AxUnsupported{perform_unsupported}` when the element has no such action, with nothing sent;
    /// `AxUnconfirmed` when the action went out and was never answered.
    fn perform(&mut self, handle: AxHandle, action: &Semantic) -> BackendResult<Delivered>;

    /// # Errors
    /// As [`Self::perform`].
    fn set_value(&mut self, handle: AxHandle, value: &str) -> BackendResult<Delivered>;
}
