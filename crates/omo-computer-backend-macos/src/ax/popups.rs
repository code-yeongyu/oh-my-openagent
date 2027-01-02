//! `setValue` on a popup button: the option with that title is pressed where it sits in the
//! accessibility tree, and the popup's own value is the verdict. The button is never pressed, so
//! its menu never opens. A popup that publishes no options while closed (a native `AppKit` one)
//! has no such route and is refused with nothing sent.

use omo_computer_core::ax::{Slice, SLICE_MS};
use omo_computer_core::backend::{BackendResult, Delivered, Refusal, SettleSource};
use omo_computer_core::error::EngineCode;

use super::actions::{unsupported, ONE, PRESS};
use super::reader::{MacAx, CHILD_BATCH};
use super::seam::{Attributes, AxServer, AxStatus, Element};

pub const ROLE: &str = "AXPopUpButton";
const OPTION_ROLE: &str = "AXMenuItem";

/// The time each of the two steps may take: reading the options, and waiting for the control to
/// report what it was given.
pub const STEP_MS: u64 = 500;

const FAILED: Refusal = Refusal::bare(EngineCode::AxFailed);

struct PopupOption {
    element: Element,
    title: Option<String>,
    enabled: bool,
}

impl<S: AxServer> MacAx<S> {
    /// Chooses the option of `popup` titled exactly `title`.
    ///
    /// # Errors
    /// With nothing sent: `AmbiguousTarget` when several options have the title, `InvalidTarget`
    /// when none has it or it is disabled, `AxUnsupported` when the popup publishes no options,
    /// `AxFailed` when they could not all be read. `AxUnconfirmed` when the option was pressed
    /// and the popup did not report it.
    pub(super) fn choose_option(
        &mut self,
        popup: Element,
        shown: &Attributes,
        title: &str,
    ) -> BackendResult<Delivered> {
        let options = self.popup_options(popup)?;
        if options.is_empty() {
            return Err(unsupported());
        }
        let mut titled = options.iter().filter(|o| o.title.as_deref() == Some(title));
        let option = match (titled.next(), titled.next()) {
            (Some(option), None) => option,
            (Some(_), Some(_)) => return Err(Refusal::bare(EngineCode::AmbiguousTarget)),
            (None, _) => return Err(Refusal::bare(EngineCode::InvalidTarget)),
        };
        if shown.enabled == Some(false) || !option.enabled {
            return Err(Refusal::bare(EngineCode::InvalidTarget));
        }
        match self.climb(option.element, PRESS) {
            // An app may also have taken a press it answered with an error or not at all.
            AxStatus::Done | AxStatus::Unanswered | AxStatus::Failed => self.reported(popup, title),
            AxStatus::Unsupported => Err(unsupported()),
            AxStatus::Gone => Err(Refusal::bare(EngineCode::StaleRef)),
        }
    }

    /// Every option under `popup`, in its menu or a group. All of them or none: an unread one
    /// could carry the same title.
    fn popup_options(&mut self, popup: Element) -> BackendResult<Vec<PopupOption>> {
        let until = self.server.now_ms().saturating_add(STEP_MS);
        let mut options = Vec::new();
        let mut containers = vec![popup];
        while let Some(container) = containers.pop() {
            let mut from = 0;
            loop {
                let slice = self.slice(until)?;
                let Slice::Read(batch) = self.server.children(container, from, CHILD_BATCH, slice)
                else {
                    return Err(FAILED);
                };
                for &element in &batch {
                    let slice = self.slice(until)?;
                    match self.server.read(element, slice) {
                        Slice::Hung | Slice::Read(None) => return Err(FAILED),
                        Slice::Read(Some(read)) if read.role == OPTION_ROLE => {
                            options.push(PopupOption {
                                element,
                                title: read.title,
                                enabled: read.enabled.unwrap_or(true),
                            });
                        }
                        Slice::Read(Some(read)) if read.child_count > 0 => containers.push(element),
                        Slice::Read(Some(_)) => {}
                    }
                }
                if batch.len() < CHILD_BATCH as usize {
                    break;
                }
                from += CHILD_BATCH;
            }
        }
        Ok(options)
    }

    /// What one read may take before `until`.
    fn slice(&self, until: u64) -> BackendResult<u64> {
        match until.saturating_sub(self.server.now_ms()) {
            0 => Err(FAILED),
            left => Ok(left.min(SLICE_MS)),
        }
    }

    /// Waits on the observer feed until `element` shows `value`; read once more at the deadline
    /// for an app that notifies nothing.
    pub(super) fn reported(&mut self, element: Element, value: &str) -> BackendResult<Delivered> {
        let until = self.server.now_ms().saturating_add(STEP_MS);
        let mut last = false;
        loop {
            if self.shows(element, value) {
                return Ok(ONE);
            }
            if last {
                return Err(Refusal::bare(EngineCode::AxUnconfirmed));
            }
            let event = self.wait_event(until);
            last = !matches!(event, Ok(Some(_))) || self.server.now_ms() >= until;
        }
    }
}
