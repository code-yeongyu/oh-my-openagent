//! The lease input guard: a low-level keyboard and a low-level mouse hook that withhold the
//! user's input while a foreground lease lives. The hooks exist only between `arm` and `disarm`,
//! and every way of losing them gives the input back: Windows removes the hooks of a process or
//! thread that ended, and the watcher removes those of a thread that stopped answering. A lost
//! guard never comes back; the next poll ends the lease.
//!
//! Not guarded: input to a window of higher integrity than this process, the secure desktop and
//! Ctrl+Alt+Del, which Windows shows to no such hook.

mod beat;
mod event;
mod judge;
#[cfg(any(windows, test))]
mod limit;
mod seam;

#[cfg(windows)]
pub mod os;
#[cfg(test)]
mod tests;

use std::sync::mpsc::channel;
use std::sync::Arc;

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};

use judge::{Judge, Report};
use seam::{HookServer, Hooks};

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
}

/// The guard of one session. Dropping it gives the input back.
pub struct Win32InputGuard<S: HookServer> {
    server: S,
    armed: Option<Armed<S::Hooks>>,
}

impl<S: HookServer> Win32InputGuard<S> {
    pub const fn new(server: S) -> Self {
        Self {
            server,
            armed: None,
        }
    }
}

impl<S: HookServer> InputGuard for Win32InputGuard<S> {
    fn arm(&mut self, policy: GuardPolicy) -> BackendResult<()> {
        self.disarm();
        let report = Arc::new(Report::default());
        let (beat, beats) = channel();
        let judge = Judge::new(policy, Arc::clone(&report));
        let lost_after = self.server.lost_after().ok_or(NO_HOOKS)?;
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
                beat::wait_for_loss(&beats, lost_after);
                watched.give_back();
            });
        if watcher.is_err() {
            armed.give_back();
            return Err(NO_HOOKS);
        }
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

    fn disarm(&mut self) {
        if let Some(armed) = self.armed.take() {
            armed.give_back();
        }
    }
}

impl<S: HookServer> Drop for Win32InputGuard<S> {
    fn drop(&mut self) {
        self.disarm();
    }
}
