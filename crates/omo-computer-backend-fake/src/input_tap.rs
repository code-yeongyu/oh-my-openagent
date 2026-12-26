//! What a host-level input tap sees over the fake: the engine's own foreground posts with the
//! tag they carried, and the user's scripted input by fake-clock time. The holder decides what
//! is forwarded; only a forwarded user input reaches the desktop, as one sink line.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::backend::FakeBackend;
use crate::clock::FakeClock;
use crate::scenario::TapKind;
use crate::sink::RecordingSink;
use crate::state::FakeState;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TappedInput {
    pub at_ms: u64,
    pub kind: TapKind,
    pub tag: Option<u64>,
    /// The engine posted it: its sink line is already written.
    pub posted: bool,
}

pub struct FakeInputTap {
    shared: Arc<Mutex<FakeState>>,
    clock: FakeClock,
    sink: RecordingSink,
}

impl FakeInputTap {
    fn lock(&self) -> MutexGuard<'_, FakeState> {
        self.shared.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The oldest input due now that no earlier call answered.
    pub fn next_due(&mut self) -> Option<TappedInput> {
        let mut state = self.lock();
        let scripted = state
            .scenario
            .input_tap_timeline
            .first()
            .map(|input| TappedInput {
                at_ms: state.start_ms.saturating_add(input.t_ms),
                kind: input.kind,
                tag: input.tag,
                posted: false,
            })
            .filter(|input| input.at_ms <= self.clock.now_ms());
        match (state.tapped_posts.front().copied(), scripted) {
            (Some(post), Some(input)) if input.at_ms < post.at_ms => {
                state.scenario.input_tap_timeline.remove(0);
                Some(input)
            }
            (Some(_), _) => state.tapped_posts.pop_front(),
            (None, Some(input)) => {
                state.scenario.input_tap_timeline.remove(0);
                Some(input)
            }
            (None, None) => None,
        }
    }

    /// Lets `input` through to the desktop.
    pub fn forward(&self, input: TappedInput) {
        if !input.posted {
            self.sink
                .record(format!("user_input {}", input.kind.as_str()));
        }
    }
}

impl FakeBackend {
    /// A tap on this fake's input; foreground posts are kept for it from now on.
    #[must_use]
    pub fn input_tap(&self) -> FakeInputTap {
        self.lock().tap_open = true;
        FakeInputTap {
            shared: Arc::clone(&self.shared),
            clock: self.clock.clone(),
            sink: self.sink.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use omo_computer_core::backend::{Backend, InputEvent, Route, TaggedInput};

    use super::TappedInput;
    use crate::scenario::TapKind;
    use crate::FakeBackend;

    #[test]
    fn a_tap_orders_posts_and_due_user_input_and_writes_only_what_it_forwards() {
        let mut fake = FakeBackend::from_json(
            r#"{"input_tap_timeline":[{"t_ms":90,"kind":"key"},{"t_ms":10,"kind":"escape"}]}"#,
        )
        .expect("scenario");
        let mut tap = fake.input_tap();
        assert_eq!(tap.next_due(), None, "nothing is due yet");
        fake.clock().advance(50);
        let escape = InputEvent::Key {
            key: "Escape".to_owned(),
            down: true,
        };
        fake.post_input(
            &TaggedInput {
                event: escape,
                tag: 7,
            },
            Route::ForegroundHid,
        )
        .expect("post");
        let user = TappedInput {
            at_ms: 10,
            kind: TapKind::Escape,
            tag: None,
            posted: false,
        };
        let own = TappedInput {
            at_ms: 50,
            tag: Some(7),
            posted: true,
            ..user
        };
        assert_eq!(tap.next_due(), Some(user));
        assert_eq!(tap.next_due(), Some(own));
        assert_eq!(tap.next_due(), None, "the key is not due");
        let posted = fake.sink().len();
        tap.forward(own);
        assert_eq!(fake.sink().len(), posted, "a post is not written twice");
        tap.forward(user);
        assert_eq!(
            fake.sink().lines().last().map(String::as_str),
            Some("user_input escape")
        );
    }
}
