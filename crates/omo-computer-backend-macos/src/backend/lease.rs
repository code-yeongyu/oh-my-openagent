//! The foreground surface of the backend: the desktop's entry and return, and the end of whatever the
//! lease's own input left down.

use omo_computer_core::backend::foreground::{Foreground, Origin, Visit};
use omo_computer_core::backend::BackendResult;

use super::inputs::Inputs;
use crate::foreground::seam::Desk;
use crate::foreground::MacForeground;
use crate::hid::HidOs;
use crate::keys::seam::KeyDesk;
use crate::pointer::seam::PointerOs;

pub(super) struct Lease<D, P: PointerOs, K: KeyDesk, H> {
    pub desktop: MacForeground<D>,
    pub inputs: Inputs<P, K, H>,
}

impl<D: Desk, P: PointerOs, K: KeyDesk, H: HidOs> Foreground for Lease<D, P, K, H> {
    fn origin(&mut self) -> BackendResult<Origin> {
        self.desktop.origin()
    }

    fn enter(&mut self, window: &str) -> BackendResult<Visit> {
        self.desktop.enter(window)
    }

    fn restore(&mut self, observed: &Origin, desired: &Origin) -> BackendResult<Origin> {
        self.desktop.restore(observed, desired)
    }

    /// What could not be released stays owed, and the session asks again when it closes.
    fn release_held(&mut self) {
        self.inputs.release_all();
    }
}
