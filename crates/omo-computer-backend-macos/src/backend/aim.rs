//! What one background input is aimed at, read again for every input: a window can change its Space
//! or go away between two of them.

use omo_computer_core::backend::{BackendResult, Refusal, Route};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Placement;

use super::inputs::{Aimed, Owner, To};
use super::{Desktop, MacBackend};
use crate::capture::placement;
use crate::capture::seam::CaptureOs;
use crate::keys::seam::KeyTarget;

impl<D: Desktop> MacBackend<D> {
    pub(super) fn placement(&self, window: &str) -> Placement {
        let Ok(number) = window.parse::<u32>() else {
            return Placement::Unknown;
        };
        let mut capture = self.capture.borrow_mut();
        let mut spaces = placement::read(capture.os_mut(), std::iter::once(number));
        spaces.remove(&number).unwrap_or_default().placement
    }

    /// Reads the whole window list, so only for a key and once for a text.
    ///
    /// # Errors
    /// The refusal of a list that cannot be read: it does not say that the window is gone.
    fn owner(&self, window: &str) -> BackendResult<Owner> {
        let listed = self.capture.borrow_mut().os_mut().window_list()?;
        let number = window.parse::<u32>().ok();
        let found = listed.into_iter().find(|w| Some(w.number) == number);
        Ok(found.map_or(Owner::Gone, |w| {
            Owner::Of(KeyTarget {
                pid: w.pid,
                window: w.number,
            })
        }))
    }

    pub(super) fn to(&self, route: &Route, is_typed: bool) -> BackendResult<To> {
        match route {
            Route::ForegroundHid => Ok(To::Front),
            Route::BackgroundWindow { window } => {
                let owner = if is_typed {
                    self.owner(window)?
                } else {
                    Owner::Unasked
                };
                Ok(To::Window(Aimed {
                    window: window.clone(),
                    placement: self.placement(window),
                    owner,
                }))
            }
            Route::Ax | Route::BackgroundPid { .. } => {
                Err(Refusal::new(EngineCode::Internal, Reason::InputUnsupported))
            }
        }
    }
}
