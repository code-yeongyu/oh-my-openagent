//! What happens to each tapped event, decided on the tap's thread alone: a busy session cannot
//! hold it up. The session reads only the [`Report`].

use std::sync::Arc;
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardVerdict, InputKind};

use super::chord::StopLatch;
use super::event::{read, Act, Held, RawEvent, Tapped};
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

/// What a test does between two steps of the judge.
#[cfg(test)]
pub(crate) type Hook = Box<dyn FnMut(Step, &Report) + Send>;

/// One lease's judge, owned by the tap's thread.
pub struct Watch {
    policy: GuardPolicy,
    report: Arc<Report>,
    stop: Arc<StopLatch>,
    ended: Option<Instant>,
    #[cfg(test)]
    pub(crate) hook: Option<Hook>,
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
        let held = self.report.held();
        match act {
            // A release of a key no app saw go down stays withheld until the limit.
            Act::Release(key) => {
                return match held.holding(source, key) {
                    Some(set) if set.remove(source, key) && !set.expired(now) => Fate::Withhold,
                    _ => Fate::Pass,
                };
            }
            // A key whose code does not fit the held set is never withheld: it passes.
            Act::Press { held: key, .. } if !HeldSet::fits(source, key) => return Fate::Pass,
            // A repeat of a key that is still withheld is no new act: it records no signal.
            Act::Press {
                held: key,
                repeats: true,
            } => {
                if let Some(set) = held.holding(source, key) {
                    return self.repeat((source, key), &set, now);
                }
            }
            Act::Press { repeats: false, .. } | Act::Scroll | Act::Move => {}
        }
        // An app may have seen the press a repeat goes with, so only a first press is held.
        let first = match act {
            Act::Press {
                held,
                repeats: false,
            } => Some(held),
            _ => None,
        };
        // (a) the key goes into the lease's set before the word is read: disarm swaps the word and
        // looks at the set after it.
        if let Some(key) = first {
            held.press(source, key);
        }
        #[cfg(test)]
        self.interleave(Step::AfterInsert);
        // (b) record the signal; a withhold without a signal only reads whether the word is open.
        let open = match verdict {
            GuardVerdict::End(signal) => self.report.record(signal, now),
            GuardVerdict::Pass | GuardVerdict::Discard => !self.report.is_closed(),
        };
        #[cfg(test)]
        if open {
            self.interleave(Step::AfterRecord);
        }
        if open && matches!(verdict, GuardVerdict::End(_)) {
            if is_chord {
                self.stop.press(raw.at);
            }
            self.ended.get_or_insert(now);
        }
        // (c) the verdict. An event whose record failed came after the lease and passes.
        let fate = match source {
            _ if !open => Fate::Pass,
            // A busy session goes on sending after its lease ended; none of it may act.
            Source::Engine if self.ended.is_some() && act != Act::Move => Fate::Withhold,
            Source::Engine => Fate::Pass,
            Source::User if self.is_over(now) => Fate::Pass,
            Source::User => Fate::Withhold,
        };
        if let Some(key) = first.filter(|_| fate == Fate::Pass) {
            self.report.held().own().remove(source, key);
        }
        fate
    }

    /// A repeat of the key that `set` has. Past the limit it passes, and the key stays in its set, so
    /// that the next repeat is not taken for the user's input to this lease. What the engine goes on
    /// sending after its lease ended has no limit: none of it may act.
    fn repeat(&mut self, (source, key): (Source, Held), set: &HeldSet, now: Instant) -> Fate {
        #[cfg(test)]
        self.interleave(Step::AfterInsert);
        let is_open = !self.report.is_closed();
        if source == Source::Engine && is_open && self.ended.is_some() {
            return Fate::Withhold;
        }
        if set.expired(now) {
            return Fate::Pass;
        }
        if is_open && self.is_over(now) {
            // An app sees the key from here on, so it gets the release too.
            set.remove(source, key);
            return Fate::Pass;
        }
        Fate::Withhold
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
        self.report.held().is_over(now)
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
