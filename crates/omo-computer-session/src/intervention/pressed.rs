//! What one stroke pressed and still owes the release of. A stroke that ends early lets go of it.

use omo_computer_core::backend::{InputEvent, Route, TaggedInput};

use crate::liveness::exited;
use crate::Session;

/// The releases a stroke owes, in the order it pressed.
#[derive(Debug, Default)]
pub(super) struct Pressed(Vec<InputEvent>);

impl Pressed {
    /// Notes an event the desktop took.
    pub(super) fn sent(&mut self, event: &InputEvent) {
        let (release, down) = match event {
            InputEvent::Button { button, down } => (
                InputEvent::Button {
                    button: *button,
                    down: false,
                },
                *down,
            ),
            InputEvent::Key { key, down } => (
                InputEvent::Key {
                    key: key.clone(),
                    down: false,
                },
                *down,
            ),
            InputEvent::PointerMove(_) | InputEvent::Scroll { .. } | InputEvent::Text(_) => return,
        };
        self.0.retain(|owed| *owed != release);
        if down {
            self.0.push(release);
        }
    }
}

impl Session {
    /// Releases what the stroke still holds, the last press first. Answers whether some of it may
    /// still be down. A process that is gone holds nothing.
    pub(super) fn let_go(
        &mut self,
        pressed: Pressed,
        (route, tag): (&Route, u64),
        window: Option<&str>,
    ) -> bool {
        let mut still_down = false;
        for event in pressed.0.into_iter().rev() {
            let released = self
                .backend
                .post_input(&TaggedInput { event, tag }, route.clone());
            if released.is_err() && exited(self.backend.as_ref(), window).is_none() {
                still_down = true;
            }
        }
        still_down
    }
}
