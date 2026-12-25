//! What happens to each tapped event, decided on the tap's thread alone: a busy session cannot
//! hold it up. The session reads only the [`Report`].

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardVerdict, InputKind};

use super::chord::StopLatch;
use super::event::{read, Act, Held, RawEvent, Tapped};
use super::report::Report;

/// How long the guard keeps withholding after the input that ended the lease, so that what the
/// user types next does not land in the lease's window. A session still busy then has lost its say.
const RESTORE_WITHIN: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub enum Fate {
    Pass,
    Withhold,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Source {
    Engine,
    User,
}

/// One lease's judge, owned by the tap's thread.
pub struct Watch {
    policy: GuardPolicy,
    report: Arc<Report>,
    stop: Arc<StopLatch>,
    ended: Option<Instant>,
    /// Presses no app saw: their releases stay withheld too, and no other release does. A release
    /// kept from an app that saw the press would leave the key down there.
    withheld: BTreeSet<(Source, Held)>,
}

impl Watch {
    pub const fn new(policy: GuardPolicy, report: Arc<Report>, stop: Arc<StopLatch>) -> Self {
        Self {
            policy,
            report,
            stop,
            ended: None,
            withheld: BTreeSet::new(),
        }
    }

    pub fn on_event(&mut self, raw: RawEvent, now: Instant) -> Fate {
        let (act, mut input) = match read(raw) {
            Tapped::Input { act, input } => (act, input),
            Tapped::Disabled => {
                self.report.lose(now);
                return Fate::Pass;
            }
        };
        // A lost tap withholds nothing: the user's input is back at once.
        if self.report.is_lost() || self.report.is_closed() {
            return Fate::Pass;
        }
        // The stop chord ends the lease as Escape does, also one that holds the input.
        let is_chord = self.stop.is_chord(&raw);
        if is_chord {
            input.kind = InputKind::Escape;
        }
        let verdict = self.policy.judge(input);
        let source = match verdict {
            GuardVerdict::Pass => Source::Engine,
            GuardVerdict::Discard | GuardVerdict::End(_) => Source::User,
        };
        // A release is judged by where its press went. It is no input of its own: the key that
        // started the agent may still be coming up.
        if let Act::Release(held) = act {
            return if self.withheld.remove(&(source, held)) {
                Fate::Withhold
            } else {
                Fate::Pass
            };
        }
        // The verdict to withhold is given only after the signal is recorded: an event whose
        // record fails came after the lease ended and passes instead.
        if let GuardVerdict::End(signal) = verdict {
            if !self.report.record(signal, now) {
                return Fate::Pass;
            }
            if is_chord {
                self.stop.press(raw.at);
            }
            self.ended.get_or_insert(now);
        }
        let fate = match source {
            // A busy session goes on sending after its lease ended; none of it may act.
            Source::Engine if self.ended.is_some() && act != Act::Move => Fate::Withhold,
            Source::Engine => Fate::Pass,
            Source::User if self.is_over(now) => Fate::Pass,
            Source::User => Fate::Withhold,
        };
        if let Act::Press { held, repeats } = act {
            match fate {
                Fate::Pass => {
                    self.withheld.remove(&(source, held));
                }
                // An app may have seen the press this repeats.
                Fate::Withhold if repeats => {}
                Fate::Withhold => {
                    self.withheld.insert((source, held));
                }
            }
        }
        fate
    }

    fn is_over(&self, now: Instant) -> bool {
        self.ended
            .is_some_and(|ended| now.duration_since(ended) >= RESTORE_WITHIN)
    }
}
