//! Interruptible typing on the fake: the text goes out scalar by scalar on the fake clock
//! (`typing_unit_ms` per scalar after the first, 0 when unscripted), the session's interrupt
//! is asked before every scalar after the first, and the delivered prefix is posted as ONE
//! Text input, so an uninterrupted text leaves exactly the sink line `post_input` leaves.

use std::thread;
use std::time::Duration;

use omo_computer_core::backend::{Backend, InputEvent, Route, TaggedInput};
use omo_computer_core::intervention::{scalars, TextDelivery};

use crate::backend::FakeBackend;
use crate::scenario::InputStall;

/// A stalled fake goes on by itself after this long, so that no test waits for ever.
pub(crate) const STALL_LIMIT: Duration = Duration::from_secs(60);
const ASK_EVERY: Duration = Duration::from_millis(10);

impl FakeBackend {
    /// Holds the input up until `is_over`, or for good.
    pub(crate) fn stall(&mut self, stall: InputStall, is_over: &mut dyn FnMut(&mut Self) -> bool) {
        self.sink.record("input stalled".to_owned());
        for _ in 0..STALL_LIMIT.as_millis() / ASK_EVERY.as_millis() {
            if !stall.hangs && is_over(self) {
                return;
            }
            thread::park_timeout(ASK_EVERY);
        }
    }

    pub(crate) fn type_interruptible(
        &mut self,
        text: &str,
        route: Route,
        tag: u64,
        interrupt: &mut dyn FnMut(&mut dyn Backend) -> bool,
    ) -> TextDelivery {
        let of = scalars(text);
        let unit_ms = self.lock().scenario.typing_unit_ms.unwrap_or(0);
        let stall = self.lock().scenario.input_stall;
        let mut prefix = String::new();
        let mut interrupted = false;
        for (index, scalar) in text.chars().enumerate() {
            if index > 0 {
                self.clock.advance(unit_ms);
                if let Some(stall) = stall.filter(|stall| stall.after as usize == index) {
                    self.stall(stall, &mut |fake| interrupt(fake));
                }
                if interrupt(self) {
                    interrupted = true;
                    break;
                }
            }
            prefix.push(scalar);
            self.lock().unit_sent();
        }
        let sent = scalars(&prefix);
        let input = TaggedInput {
            event: InputEvent::Text(prefix),
            tag,
        };
        match self.post_input(&input, route) {
            Ok(_) => TextDelivery {
                sent,
                of,
                refusal: None,
                interrupted,
            },
            Err(refusal) => TextDelivery {
                sent: 0,
                of,
                refusal: Some(refusal),
                interrupted: false,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use omo_computer_core::backend::{Backend, Route};

    use crate::{FakeBackend, FakeClock, FakeScenario, RecordingSink};

    /// Window 101 exists so a background input addressed to it is delivered (row 21a refuses an
    /// address the desktop does not hold).
    const WINDOW_101: &str = r#""windows":[{"id":"101","title":"Untitled - Notes","app":"Notes","pid":4242,"x":100,"y":120,"width":800,"height":600,"focused":true,"elevated":null}]"#;

    fn fake(unit: &str) -> (FakeBackend, RecordingSink) {
        let sink = RecordingSink::default();
        let sep = if unit.is_empty() { "" } else { "," };
        let scenario =
            FakeScenario::from_json(&format!("{{{WINDOW_101}{sep}{unit}}}")).expect("scenario");
        (
            FakeBackend::with_parts(scenario, FakeClock::default(), sink.clone()),
            sink,
        )
    }

    #[test]
    fn an_uninterrupted_text_leaves_the_same_single_sink_line_as_post_input() {
        let (mut backend, sink) = fake("");
        let delivery = backend.post_text(
            "hunter2",
            Route::BackgroundWindow {
                window: "101".to_owned(),
            },
            9,
            &mut |_| false,
        );
        assert_eq!(
            (delivery.sent, delivery.of, delivery.interrupted),
            (7, 7, false)
        );
        assert_eq!(
            sink.lines(),
            vec![r#"post_input route=backgroundwindow tag=9 text "hunter2""#.to_owned()]
        );
    }

    #[test]
    fn an_interrupt_after_the_third_scalar_posts_exactly_that_prefix() {
        let (mut backend, sink) = fake(r#""typing_unit_ms":10"#);
        let start = Backend::clock(&backend).expect("clock").now_ms();
        let asked = Cell::new(0);
        let delivery = backend.post_text(
            "abcdefghij",
            Route::BackgroundWindow {
                window: "101".to_owned(),
            },
            1,
            &mut |b: &mut dyn Backend| {
                asked.set(asked.get() + 1);
                b.clock().is_some_and(|clock| clock.now_ms() >= start + 30)
            },
        );
        assert_eq!(
            (delivery.sent, delivery.of, delivery.interrupted),
            (3, 10, true)
        );
        assert_eq!(asked.get(), 3);
        assert_eq!(
            sink.lines(),
            vec![r#"post_input route=backgroundwindow tag=1 text "abc""#.to_owned()]
        );
    }
}
