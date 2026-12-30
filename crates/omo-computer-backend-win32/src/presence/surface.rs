//! The caller's half of the surface: it starts the window thread, waits for proof that the marks
//! are up, and waits for them to be gone.

use std::convert::Infallible;
use std::sync::mpsc::{channel, sync_channel, Receiver, RecvTimeoutError, TryRecvError};
use std::thread::JoinHandle;
use std::time::Duration;

use omo_computer_core::backend::{BackendResult, Presence, PRESENCE_UNAVAILABLE};

use super::mark::{Colour, Fault};
use super::raise::{serve, Desktop, Reports, Stopper};

/// The window thread that owns the marks.
struct Worker<S> {
    stopper: S,
    /// Disconnects when the marks start to go down.
    up: Receiver<Infallible>,
    /// Disconnects when every mark is gone.
    ended: Receiver<Infallible>,
    /// Held so the OS cannot give the thread's id, which a stop is posted to, to another thread.
    _thread: JoinHandle<()>,
}

/// Nothing is ever sent on a report channel; only its end carries news.
fn open(reports: &Receiver<Infallible>) -> bool {
    matches!(reports.try_recv(), Err(TryRecvError::Empty))
}

pub struct Surface<D: Desktop> {
    spec: D::Spec,
    patience: Duration,
    worker: Option<Worker<D::Stopper>>,
}

impl<D: Desktop> Surface<D> {
    /// A surface with nothing on screen; `patience` bounds every wait for the window thread.
    #[must_use]
    pub const fn new(spec: D::Spec, patience: Duration) -> Self {
        Self {
            spec,
            patience,
            worker: None,
        }
    }

    /// Puts the marks up. A surface that is already up stays as it is; one that was lost since
    /// is put up again.
    ///
    /// # Errors
    /// The fault that kept a mark off the screen; no mark is left behind.
    pub fn raise(&mut self) -> Result<(), Fault> {
        if self.is_up() {
            return Ok(());
        }
        self.lower()?;
        let (ready, answer) = sync_channel(0);
        let (up_token, up) = channel();
        let (ended_token, ended) = channel();
        let reports = Reports {
            ready,
            up: up_token,
            ended: ended_token,
        };
        let spec = self.spec.clone();
        let thread = std::thread::Builder::new()
            .name("omo-computer-presence".into())
            .spawn(move || serve::<D>(spec, reports))
            .map_err(|_| Fault::Thread)?;
        let stopper = answer
            .recv_timeout(self.patience)
            .map_err(|error| match error {
                RecvTimeoutError::Timeout => Fault::Timeout,
                RecvTimeoutError::Disconnected => Fault::Thread,
            })??;
        self.worker = Some(Worker {
            stopper,
            up,
            ended,
            _thread: thread,
        });
        Ok(())
    }

    /// Takes the marks down and waits until they are gone.
    ///
    /// # Errors
    /// `Timeout` when the window thread has not ended yet; another call waits again.
    pub fn lower(&mut self) -> Result<(), Fault> {
        let Some(worker) = self.worker.take() else {
            return Ok(());
        };
        if open(&worker.up) {
            worker.stopper.stop();
        }
        match worker.ended.recv_timeout(self.patience) {
            Err(RecvTimeoutError::Disconnected) => Ok(()),
            Err(RecvTimeoutError::Timeout) => {
                self.worker = Some(worker);
                Err(Fault::Timeout)
            }
            Ok(never) => match never {},
        }
    }
}

impl<D: Desktop> Drop for Surface<D> {
    fn drop(&mut self) {
        // The stop is posted either way, so a slow window thread still takes its marks down.
        let _ = self.lower();
    }
}

impl<D: Desktop> Presence for Surface<D> {
    fn set_colour(&mut self, colour: Colour) {
        D::paint(&mut self.spec, colour);
    }

    fn is_up(&mut self) -> bool {
        self.worker.as_ref().is_some_and(|worker| open(&worker.up))
    }

    fn show(&mut self) -> BackendResult<()> {
        self.raise().map_err(|_| PRESENCE_UNAVAILABLE)
    }

    fn hide(&mut self) -> BackendResult<()> {
        self.lower().map_err(|_| PRESENCE_UNAVAILABLE)
    }
}
