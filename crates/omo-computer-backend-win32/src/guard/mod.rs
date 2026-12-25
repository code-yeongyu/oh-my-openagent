//! The lease input guard: a low-level keyboard and a low-level mouse hook that withhold the
//! user's input while a foreground lease lives. Every way of losing them gives the input back:
//! Windows removes the hooks of a process or thread that ended, and the watcher removes those of a
//! thread that stopped answering. A lost guard never comes back; the next poll ends the lease.
//!
//! `disarm` ends the judging. The hooks stay in only while a key or button whose press they withheld
//! is still down, for [`DRAIN_WITHIN`] at most, and keep nothing else from the apps. A lease that
//! begins meanwhile takes that over: its hooks go in before the last ones go out, and both work on
//! one set of keys, so no event falls between them and none waits for the other's thread.
//!
//! Not guarded: input to a window of higher integrity than this process, the secure desktop and
//! Ctrl+Alt+Del, which Windows shows to no such hook.

mod beat;
mod event;
mod judge;
#[cfg(any(windows, test))]
mod limit;
mod report;
mod seam;
mod user_input;

#[cfg(windows)]
pub mod os;
#[cfg(test)]
pub mod tests;

use std::sync::mpsc::channel;
use std::sync::Arc;

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};

use beat::End;
use judge::{Judge, DRAIN_WITHIN};
use report::Report;
use seam::{HookServer, Hooks};
use user_input::ArmedReport;

pub use user_input::{HearsTheUser, UserInput};

/// Windows gave no hooks.
const NO_HOOKS: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::NoListener);
/// Hooks that may no longer hear the user's input.
const DEAF: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::Deaf);

struct Armed<H> {
    hooks: Arc<H>,
    report: Arc<Report>,
}

impl<H: Hooks> Armed<H> {
    fn give_back(&self) {
        self.report.close();
        self.hooks.remove();
    }

    /// A drain the next lease took over is that one's to end.
    fn finish(&self) {
        if !self.report.is_taken_over() {
            self.report.close();
        }
        self.hooks.remove();
    }
}

/// The guard of one session. Dropping it gives the input back.
pub struct Win32InputGuard<S: HookServer> {
    server: S,
    armed: Option<Armed<S::Hooks>>,
    /// The last lease. Its hooks are in until what they withheld is up.
    last: Option<Armed<S::Hooks>>,
    user_input: ArmedReport,
}

impl<S: HookServer> Win32InputGuard<S> {
    pub fn new(server: S) -> Self {
        Self {
            server,
            armed: None,
            last: None,
            user_input: ArmedReport::default(),
        }
    }

    /// Ends the lease and answers the strongest signal no poll did, also when the guard was lost.
    /// `None` when nothing was armed. What was withheld and is still down stays so until it comes
    /// up or [`DRAIN_WITHIN`] has passed.
    #[must_use = "an unread Escape is the user's stop"]
    pub fn disarm(&mut self) -> Option<GuardSignal> {
        let armed = self.armed.take()?;
        let now = self.server.now();
        let unread = armed.report.end(now + DRAIN_WITHIN);
        if armed.report.is_over(now) {
            armed.give_back();
        }
        self.last = Some(armed);
        unread
    }

    /// Gives all of the input back at once.
    fn let_go(&mut self) {
        for hooks in [self.armed.take(), self.last.take()].into_iter().flatten() {
            hooks.give_back();
        }
    }
}

impl<S: HookServer> InputGuard for Win32InputGuard<S> {
    fn arm(&mut self, policy: GuardPolicy) -> BackendResult<()> {
        if let Some(armed) = self.armed.take() {
            armed.give_back();
            self.last = Some(armed);
        }
        let (beat, beats) = channel();
        let lost_after = self.server.lost_after().ok_or(NO_HOOKS)?;
        let now = self.server.now();
        let last = self.last.as_ref().map(|last| &last.report);
        if let Some(last) = last.filter(|last| !last.ran_within(lost_after, now)) {
            last.close();
        }
        let report = Arc::new(Report::taking_over(last, now));
        let mut judge = Judge::new(policy, Arc::clone(&report), lost_after);
        judge.follow(last.cloned());
        let hooks = self.server.install(judge, beat).ok_or(NO_HOOKS)?;
        let armed = Armed {
            hooks: Arc::new(hooks),
            report,
        };
        let watched = Armed {
            hooks: Arc::clone(&armed.hooks),
            report: Arc::clone(&armed.report),
        };
        let watcher = std::thread::Builder::new()
            .name("omo-computer-guard-beat".into())
            .spawn(move || {
                let is_over = |now| watched.report.is_over(now);
                let mut end = beat::wait_for_loss(&beats, lost_after, is_over);
                if end == End::Over {
                    watched.finish();
                    // The thread may still have an event it did not answer.
                    end = beat::wait_for_loss(&beats, lost_after, |_| false);
                }
                if end == End::Lost {
                    watched.report.lose();
                }
                watched.finish();
            });
        if watcher.is_err() {
            armed.give_back();
            return Err(NO_HOOKS);
        }
        if let Some(last) = self.last.take() {
            last.report.hand_over();
            last.hooks.remove();
        }
        self.user_input.set(Arc::clone(&armed.report));
        self.armed = Some(armed);
        Ok(())
    }

    fn poll(&mut self) -> BackendResult<Option<GuardSignal>> {
        let armed = self.armed.as_ref().ok_or(NO_HOOKS)?;
        // Read first: a signal put before the loss still says why the lease ends.
        let is_lost = armed.report.is_closed();
        match armed.report.take() {
            None if is_lost => Err(DEAF),
            signal => Ok(signal),
        }
    }

    /// The trait has no answer for the unread signal yet; the inherent method has.
    fn disarm(&mut self) {
        let _unread = Self::disarm(self);
    }
}

impl<S: HookServer> HearsTheUser for Win32InputGuard<S> {
    fn user_input(&self) -> Box<dyn UserInput> {
        Box::new(self.user_input.clone())
    }
}

impl<S: HookServer> Drop for Win32InputGuard<S> {
    fn drop(&mut self) {
        self.let_go();
    }
}
