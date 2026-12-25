//! What is done to a control through its own interfaces, so nothing goes through the pointer or the
//! focus: `press` runs its command action, `set_value` replaces its text.

use omo_computer_core::ax::AxHandle;
use omo_computer_core::backend::{BackendResult, Delivered, Refusal, Semantic};
use omo_computer_core::error::{EngineCode, Reason};

use crate::bus::{Bus, BusError, BusResult, ObjectFacts, ObjectId, TEXT_LIMIT};
use crate::owner::WindowSource;
use crate::reader::{AtspiTree, PASSWORD};

/// The action names that mean `press`, the plainest first: a toolkit that offers `press` and
/// `release` beside `click` means the two halves of one.
const PRESS: [&str; 6] = ["click", "activate", "press", "toggle", "invoke", "jump"];

const UNSUPPORTED: Refusal = Refusal::new(EngineCode::AxUnsupported, Reason::PerformUnsupported);

/// The one act went out, and this is what the application said to it.
fn sent(answer: BusResult<bool>) -> BackendResult<Delivered> {
    match answer {
        Ok(true) => Ok(Delivered { count: 1, of: 1 }),
        Ok(false) | Err(BusError::NoBus | BusError::Failed(_)) => {
            Err(Refusal::bare(EngineCode::AxFailed))
        }
        Err(BusError::Timeout) => Err(Refusal::bare(EngineCode::AxUnconfirmed)),
    }
}

impl<B: Bus, W: WindowSource> AtspiTree<B, W> {
    /// Performs `action` on the element behind `handle`. Only `press` exists on AT-SPI.
    ///
    /// # Errors
    /// With nothing sent: `StaleRef` for an element that is gone or whose window changed hands,
    /// `AxUnsupported{perform_unsupported}` for another action or a control without one.
    /// `AxFailed` when the application refused, `AxUnconfirmed` when it did not answer.
    pub fn perform(&mut self, handle: AxHandle, action: &Semantic) -> BackendResult<Delivered> {
        if action.0 != "press" {
            return Err(UNSUPPORTED);
        }
        let (object, facts) = self.acting(handle)?;
        let index = PRESS
            .iter()
            .find_map(|rung| {
                facts
                    .actions
                    .iter()
                    .position(|name| name.eq_ignore_ascii_case(rung))
            })
            .and_then(|index| i32::try_from(index).ok())
            .ok_or(UNSUPPORTED)?;
        sent(self.bus.act(&object, index))
    }

    /// Replaces the text of the element behind `handle` and confirms it by reading it back.
    ///
    /// # Errors
    /// As [`Self::perform`]; a password field is refused too, since its contents are never read.
    /// `AxUnconfirmed` when the text reads back as something else.
    pub fn set_value(&mut self, handle: AxHandle, text: &str) -> BackendResult<Delivered> {
        let (object, facts) = self.acting(handle)?;
        if !facts.editable || facts.role == PASSWORD {
            return Err(UNSUPPORTED);
        }
        let delivered = sent(self.bus.set_text(&object, text))?;
        let written = text.chars().take(usize::from(TEXT_LIMIT));
        match self.bus.text(&object) {
            Ok(now) if now.chars().eq(written) => Ok(delivered),
            _ => Err(Refusal::bare(EngineCode::AxUnconfirmed)),
        }
    }

    /// The enabled element behind `handle`, in the window it was read in.
    fn acting(&mut self, handle: AxHandle) -> BackendResult<(ObjectId, ObjectFacts)> {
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
        match self.bus.read(&object) {
            Ok(facts) if facts.states.enabled => Ok((object, facts)),
            Ok(_) => Err(UNSUPPORTED),
            Err(BusError::Timeout) => Err(Refusal::bare(EngineCode::AxFailed)),
            Err(BusError::NoBus | BusError::Failed(_)) => Err(stale),
        }
    }
}
