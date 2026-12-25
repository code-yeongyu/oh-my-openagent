//! What happens to each tapped event, decided on the tap's thread alone: a busy session cannot
//! hold it up. The session reads only the [`Report`].

use std::sync::Arc;
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardVerdict, InputKind};

use super::chord::StopLatch;
use super::event::{read, Act, RawEvent, Tapped};
use super::held::{HeldSet, Source};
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

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Step {
    AfterInsert,
    AfterRecord,
}

/// One lease's judge, owned by the tap's thread.
pub struct Watch {
    policy: GuardPolicy,
    report: Arc<Report>,
    stop: Arc<StopLatch>,
    ended: Option<Instant>,
    #[cfg(test)]
    pub(crate) hook: Option<Box<dyn FnMut(Step, &Report) + Send>>,
}

impl Watch {
    pub const fn new(policy: GuardPolicy, report: Arc<Report>, stop: Arc<StopLatch>) -> Self {
        Self {
            policy,
            report,
            stop,
            ended: None,
            #[cfg(test)]
            hook: None,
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
        if self.report.is_lost() {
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
        if let Act::Release(key) = act {
            // A release of a key no app saw pressed stays withheld until it is up or the limit.
            if !HeldSet::fits(source, key) || !self.report.held().remove(source, key) {
                return Fate::Pass;
            }
            return if self.report.held().expired(now) {
                Fate::Pass
            } else {
                Fate::Withhold
            };
        }
        let press = match act {
            Act::Press { held, repeats } => Some((held, repeats)),
            _ => None,
        };
        if let Some((key, _)) = press {
            // A key whose code does not fit the held set is never withheld: it passes.
            if !HeldSet::fits(source, key) {
                return Fate::Pass;
            }
        }
        // A first press ends the drain of its key and is judged as this user's input.
        if let Some((key, false)) = press {
            self.report.held().remove(source, key);
        }
        // A repeat of a key that is still withheld is the drain's: no new act, no signal.
        let drain_repeat = matches!(press, Some((key, true)) if self.report.held().contains(source, key));
        // (a) the key goes into the shared set before the word is read: disarm swaps the word
        // and looks at the set after it. A repeat of a press the apps saw is no press of its own.
        let inserted = match press {
            Some((key, false)) => self.report.held().insert(source, key),
            Some((key, true)) if drain_repeat => self.report.held().insert(source, key),
            _ => false,
        };
        #[cfg(test)]
        self.interleave(Step::AfterInsert);
        // (b) record the signal; a withhold without a signal only reads whether the word is open.
        let open = match verdict {
            GuardVerdict::End(signal) if !drain_repeat => self.report.record(signal, now),
            _ => !self.report.is_closed(),
        };
        if !open {
            if inserted {
                if let Some((key, _)) = press {
                    self.report.held().remove(source, key);
                }
                return Fate::Pass;
            }
            if drain_repeat {
                return if self.report.held().expired(now) {
                    Fate::Pass
                } else {
                    Fate::Withhold
                };
            }
            return Fate::Pass;
        }
        #[cfg(test)]
        self.interleave(Step::AfterRecord);
        if let GuardVerdict::End(_) = verdict {
            if !drain_repeat {
                if is_chord {
                    self.stop.press(raw.at);
                }
                self.ended.get_or_insert(now);
            }
        }
        // (c) the verdict.
        let fate = if drain_repeat {
            let pass = if self.report.is_closed() {
                self.report.held().expired(now)
            } else {
                self.report.held().expired(now) || self.is_over(now)
            };
            if pass { Fate::Pass } else { Fate::Withhold }
        } else {
            match source {
                // A busy session goes on sending after its lease ended; none of it may act.
                Source::Engine if self.ended.is_some() && act != Act::Move => Fate::Withhold,
                Source::Engine => Fate::Pass,
                Source::User if self.is_over(now) => Fate::Pass,
                Source::User => Fate::Withhold,
            }
        };
        if fate == Fate::Pass {
            if let Some((key, _)) = press {
                self.report.held().remove(source, key);
            }
        }
        fate
    }

    /// Whether the tap can go: the guard is closed with nothing left withheld or past the limit,
    /// or the tap was lost.
    pub fn is_drained(&self, now: Instant) -> bool {
        if self.report.is_lost() {
            return true;
        }
        if !self.report.is_closed() {
            return false;
        }
        let held = self.report.held();
        held.is_empty() || held.expired(now)
    }

    fn is_over(&self, now: Instant) -> bool {
        self.ended
            .is_some_and(|ended| now.duration_since(ended) >= RESTORE_WITHIN)
    }

    #[cfg(test)]
    fn interleave(&mut self, step: Step) {
        if let Some(mut hook) = self.hook.take() {
            hook(step, &self.report);
            self.hook = Some(hook);
        }
    }
}
