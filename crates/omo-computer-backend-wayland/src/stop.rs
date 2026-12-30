//! The stop chord, heard by the compositor.

use std::io::Write as _;
use std::sync::Arc;

use omo_computer_core::backend::{BackendResult, Refusal, StopListener};
use omo_computer_core::error::{EngineCode, Reason};

use crate::link::Link;
use crate::portal::Portal;

/// Nothing hears the stop chord, which no stop policy admits input under.
pub const DEAF: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::Deaf);

pub struct PortalStop {
    link: Arc<Link>,
    portal: Arc<Portal>,
    /// The portal session the chord was bound in.
    session: String,
}

impl PortalStop {
    /// Binds `trigger` for a new stop path. A press from before does not count for it.
    ///
    /// # Errors
    /// `StopPathUnavailable{deaf}` when the desktop does not listen for it.
    pub fn arm(link: Arc<Link>, portal: Arc<Portal>, trigger: &str) -> BackendResult<Self> {
        link.update(|shared| shared.stop = false);
        portal.unbind();
        if !portal.offers().shortcuts {
            return Err(DEAF);
        }
        let session = portal.bind_stop(trigger).map_err(|failure| {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-wayland: no stop chord: {failure:?}"
            );
            DEAF
        })?;
        Ok(Self {
            link,
            portal,
            session,
        })
    }
}

impl StopListener for PortalStop {
    fn poll_stop(&mut self) -> BackendResult<bool> {
        self.link.update(|shared| {
            let pressed = std::mem::take(&mut shared.stop);
            // A press that was heard counts even if the listener is gone by now.
            if pressed || shared.chord {
                Ok(pressed)
            } else {
                Err(DEAF)
            }
        })
    }
}

impl Drop for PortalStop {
    fn drop(&mut self) {
        self.portal.unbind_stop(&self.session);
    }
}
