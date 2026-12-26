//! The predicates only a fresh observation can answer: a text in the tree and the state of one
//! element. The window is read again on each of its observer events, never on a timer.

use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::observation::Observation;
use omo_computer_core::params::ElementState;
use omo_computer_core::results::WaitOutcome;

use crate::refs::Unresolved;
use crate::session::Session;
use crate::settle::{feed, Feed};

impl Session {
    pub(super) fn wait_text(
        &mut self,
        target: &str,
        timeout_ms: u64,
        text: &str,
    ) -> Result<WaitOutcome, Unresolved> {
        self.wait_observed(target, timeout_ms, |_, observation| {
            Ok(observation
                .tree
                .as_deref()
                .is_some_and(|tree| tree.contains(text)))
        })
    }

    /// Waits for the element `reference` names to be in `state`.
    ///
    /// # Errors
    /// The refusal of a ref that names no element any more: it says nothing about the screen.
    pub(super) fn wait_element(
        &mut self,
        target: &str,
        timeout_ms: u64,
        mut reference: String,
        state: ElementState,
    ) -> Result<WaitOutcome, Unresolved> {
        self.wait_observed(target, timeout_ms, |session, observation| {
            session.element_in(&mut reference, state, observation.complete)
        })
    }

    /// Re-observes `target` on each of its observer events until `done` holds.
    fn wait_observed(
        &mut self,
        target: &str,
        timeout_ms: u64,
        mut done: impl FnMut(&mut Self, &Observation) -> Result<bool, Unresolved>,
    ) -> Result<WaitOutcome, Unresolved> {
        let start = feed(self.backend.as_mut(), &mut self.funnel.control).map(|feed| feed.now_ms());
        let Some(start) = start else {
            return Ok(WaitOutcome::Unsupported);
        };
        let deadline = start.saturating_add(timeout_ms);
        loop {
            let observation = self.observe_now(target)?;
            if done(self, &observation)? {
                return Ok(WaitOutcome::Matched);
            }
            let Some(mut feed) = feed(self.backend.as_mut(), &mut self.funnel.control) else {
                return Ok(WaitOutcome::Unsupported);
            };
            loop {
                match feed.wait_event(deadline) {
                    Err(_) => return Ok(WaitOutcome::Unsupported),
                    Ok(None) => return Ok(WaitOutcome::Timeout),
                    Ok(Some(event)) if event.window == target => break,
                    Ok(Some(_)) => {}
                }
            }
        }
    }

    /// Whether the element `reference` names is in `state` now. A found element moves
    /// `reference` to the newest observation, so the wait outlives the generation of its token.
    /// `complete` is whether that observation read the whole window: an element missing from a
    /// partial one is not gone.
    fn element_in(
        &mut self,
        reference: &mut String,
        state: ElementState,
        complete: bool,
    ) -> Result<bool, Unresolved> {
        let Some(reader) = self.backend.ax_reader() else {
            return Ok(false);
        };
        let unresolved = match self.refs.resolve(reference, true, reader) {
            Ok(found) => {
                if let Some(newest) = self.refs.newest_token(&found) {
                    *reference = newest;
                }
                return Ok(match state {
                    ElementState::Gone => false,
                    ElementState::Enabled => found.live.enabled.unwrap_or(true),
                    ElementState::Visible => found.live.bounds.is_some(),
                });
            }
            Err(unresolved) => unresolved,
        };
        match (unresolved.refusal.code, unresolved.refusal.reason) {
            // Absent as it was read. The newest observation may still hold it under a new label.
            (EngineCode::StaleRef, Some(Reason::SavedRefAbsent)) => {
                match self.refs.newest_by_number(reference) {
                    None => Ok(state == ElementState::Gone && complete),
                    Some(newest) if newest != *reference => {
                        *reference = newest;
                        self.element_in(reference, state, complete)
                    }
                    Some(_) => Ok(false),
                }
            }
            // The element could not be told apart this time; the next read may tell.
            (EngineCode::Timeout | EngineCode::AmbiguousTarget, _) => Ok(false),
            _ => Err(unresolved),
        }
    }
}
