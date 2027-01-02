//! Text as the session types it: one character at a time, so that it can end between two.

use omo_computer_core::backend::{Backend, BackendClock, Route};
use omo_computer_core::intervention::{scalars, TextDelivery};

use super::inputs::To;
use super::{Desktop, MacBackend};

impl<D: Desktop> MacBackend<D> {
    /// Types character by character. `interrupt` is asked before every one after the first.
    pub(super) fn type_text(
        &mut self,
        text: &str,
        route: &Route,
        tag: u64,
        interrupt: &mut dyn FnMut(&mut dyn Backend) -> bool,
    ) -> TextDelivery {
        let mut delivery = TextDelivery {
            sent: 0,
            of: scalars(text),
            refusal: None,
            interrupted: false,
        };
        let to = match self.to(route, true) {
            Ok(to) => to,
            Err(refusal) => {
                delivery.refusal = Some(refusal);
                return delivery;
            }
        };
        for character in text.chars() {
            if delivery.sent > 0 && interrupt(self) {
                delivery.interrupted = true;
                break;
            }
            let sent = self.inputs.character(&to, character, tag);
            self.note_sent(&to);
            if let Err(refusal) = sent {
                delivery.refusal = Some(refusal);
                break;
            }
            delivery.sent += 1;
        }
        self.inputs.text_ended();
        delivery
    }

    pub(super) fn note_sent(&self, to: &To) {
        match to {
            To::Front => self.sent_ms.set(Some(self.host.now_ms())),
            To::Window(_) => {}
        }
    }
}
