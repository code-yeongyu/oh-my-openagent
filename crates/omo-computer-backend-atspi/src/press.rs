//! `press`: the control's own command action, so nothing goes through the pointer or the focus.

use omo_computer_core::ax::AxHandle;
use omo_computer_core::backend::{BackendResult, Delivered, Refusal, Semantic};
use omo_computer_core::error::{EngineCode, Reason};

use crate::bus::{Bus, BusError};
use crate::owner::WindowSource;
use crate::reader::AtspiTree;

/// The action names that mean `press`, the plainest first: a toolkit that offers `press` and
/// `release` beside `click` means the two halves of one.
const PRESS: [&str; 6] = ["click", "activate", "press", "toggle", "invoke", "jump"];

impl<B: Bus, W: WindowSource> AtspiTree<B, W> {
    /// Performs `action` on the element behind `handle`. Only `press` exists on AT-SPI.
    ///
    /// # Errors
    /// With nothing sent: `StaleRef` for an element that is gone or whose window changed hands,
    /// `AxUnsupported{perform_unsupported}` for another action or a control without one.
    /// `AxFailed` when the application refused, `AxUnconfirmed` when it did not answer.
    pub fn perform(&mut self, handle: AxHandle, action: &Semantic) -> BackendResult<Delivered> {
        let unsupported = Refusal::new(EngineCode::AxUnsupported, Reason::PerformUnsupported);
        if action.0 != "press" {
            return Err(unsupported);
        }
        let stale = Refusal::bare(EngineCode::StaleRef);
        let (object, context) = self.objects.get(handle).ok_or(stale.clone())?;
        let same = self.windows.windows().iter().any(|window| {
            window.id == context.window
                && window.pid == context.pid
                && window.process_start == context.process_start
        });
        if !same {
            return Err(Refusal::new(EngineCode::StaleRef, Reason::IdentityChanged));
        }
        let facts = match self.bus.read(&object) {
            Ok(facts) => facts,
            Err(BusError::Timeout) => return Err(Refusal::bare(EngineCode::AxFailed)),
            Err(BusError::NoBus | BusError::Failed(_)) => return Err(stale),
        };
        let index = PRESS
            .iter()
            .find_map(|rung| {
                facts
                    .actions
                    .iter()
                    .position(|name| name.eq_ignore_ascii_case(rung))
            })
            .and_then(|index| i32::try_from(index).ok())
            .filter(|_| facts.states.enabled)
            .ok_or(unsupported)?;
        match self.bus.act(&object, index) {
            Ok(true) => Ok(Delivered { count: 1, of: 1 }),
            Ok(false) | Err(BusError::NoBus | BusError::Failed(_)) => {
                Err(Refusal::bare(EngineCode::AxFailed))
            }
            Err(BusError::Timeout) => Err(Refusal::bare(EngineCode::AxUnconfirmed)),
        }
    }
}
