//! The surface's window thread: it puts one proven mark on every monitor, keeps the marks on
//! the monitors as they change, and takes every mark down before it ends.

use std::convert::Infallible;
use std::sync::mpsc::{Sender, SyncSender};

use super::mark::{prove, Colour, Facts, Fault, Monitor};

/// Placements tried while the monitors keep changing under them.
const PLACEMENTS: usize = 3;

/// What the window thread wakes for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    DisplaysChanged,
    Stop,
}

/// Ends the window thread's event loop from another thread.
pub trait Stopper: Send {
    fn stop(&self);
}

/// The OS calls behind the marks. A value lives and dies on the window thread.
pub trait Desktop: Sized + 'static {
    type Spec: Clone + Send + 'static;
    type Mark;
    type Stopper: Stopper + 'static;

    /// Gives the marks of every later raise this colour.
    fn paint(spec: &mut Self::Spec, colour: Colour);

    /// # Errors
    /// The thread cannot own marks.
    fn open(spec: Self::Spec) -> Result<Self, Fault>;
    fn stopper(&self) -> Self::Stopper;
    /// The monitors in a stable order.
    ///
    /// # Errors
    /// They cannot be read.
    fn monitors(&mut self) -> Result<Vec<Monitor>, Fault>;
    /// A hidden mark on `monitor`. From here on it hears display changes.
    ///
    /// # Errors
    /// The window or its shape cannot be made; nothing is left behind.
    fn create(&mut self, monitor: Monitor) -> Result<Self::Mark, Fault>;
    /// Takes the mark out of captures; [`Self::facts`] says whether that held.
    fn exclude(&mut self, mark: &Self::Mark);
    fn facts(&mut self, mark: &Self::Mark) -> Facts;
    fn reveal(&mut self, mark: &Self::Mark);
    fn destroy(&mut self, mark: Self::Mark);
    /// Blocks until the next event.
    fn next_event(&mut self) -> Event;
}

/// The marks on screen and the monitors they were placed for.
struct Raised<M> {
    monitors: Vec<Monitor>,
    marks: Vec<M>,
}

/// What the window thread tells its caller.
pub struct Reports<S> {
    /// A rendezvous: when the caller gave up waiting, the answer cannot be delivered and the
    /// marks go down again.
    pub ready: SyncSender<Result<S, Fault>>,
    /// Dropped before the first mark goes down for good.
    pub up: Sender<Infallible>,
    /// Dropped after the last mark is gone.
    pub ended: Sender<Infallible>,
}

/// The window thread's body.
pub fn serve<D: Desktop>(spec: D::Spec, reports: Reports<D::Stopper>) {
    let Reports { ready, up, ended } = reports;
    match D::open(spec).and_then(|mut desktop| Ok((raise(&mut desktop)?, desktop))) {
        Ok((raised, mut desktop)) => {
            let stopper = desktop.stopper();
            let raised = if ready.send(Ok(stopper)).is_ok() {
                follow(&mut desktop, raised)
            } else {
                raised
            };
            drop(up);
            take_down(&mut desktop, raised.marks);
        }
        Err(fault) => {
            // A caller that gave up waiting has already reported its own fault.
            let _ = ready.send(Err(fault));
        }
    }
    drop(ended);
}

/// Keeps the marks on the monitors until the caller stops the surface or a change cannot be
/// followed; returns the marks still up.
fn follow<D: Desktop>(desktop: &mut D, mut raised: Raised<D::Mark>) -> Raised<D::Mark> {
    loop {
        match desktop.next_event() {
            Event::Stop => return raised,
            Event::DisplaysChanged => match desktop.monitors() {
                Ok(now) if now == raised.monitors => {}
                Ok(_) => match raise(desktop) {
                    // The new marks are up before the old ones go: the border never blinks, and
                    // some mark hears the next change throughout.
                    Ok(next) => {
                        let old = std::mem::replace(&mut raised, next);
                        take_down(desktop, old.marks);
                    }
                    Err(_) => return raised,
                },
                Err(_) => return raised,
            },
        }
    }
}

fn raise<D: Desktop>(desktop: &mut D) -> Result<Raised<D::Mark>, Fault> {
    let mut monitors = desktop.monitors()?;
    for _ in 0..PLACEMENTS {
        let mut marks = Vec::with_capacity(monitors.len());
        let placed = place(desktop, &monitors, &mut marks).and_then(|()| {
            // Only a mark hears display changes, so one from before the first mark existed shows
            // up here or nowhere.
            let now = desktop.monitors()?;
            if now == monitors {
                reveal(desktop, &marks)?;
            }
            Ok(now)
        });
        match placed {
            Ok(now) if now == monitors => return Ok(Raised { monitors, marks }),
            Ok(now) => {
                take_down(desktop, marks);
                monitors = now;
            }
            Err(fault) => {
                take_down(desktop, marks);
                return Err(fault);
            }
        }
    }
    Err(Fault::Unsettled)
}

/// One hidden, proven mark per monitor.
fn place<D: Desktop>(
    desktop: &mut D,
    monitors: &[Monitor],
    marks: &mut Vec<D::Mark>,
) -> Result<(), Fault> {
    if monitors.is_empty() {
        return Err(Fault::NoMonitor);
    }
    for monitor in monitors {
        let mark = desktop.create(*monitor)?;
        desktop.exclude(&mark);
        let facts = desktop.facts(&mark);
        marks.push(mark);
        prove(facts)?;
    }
    Ok(())
}

fn reveal<D: Desktop>(desktop: &mut D, marks: &[D::Mark]) -> Result<(), Fault> {
    for mark in marks {
        desktop.reveal(mark);
        let facts = desktop.facts(mark);
        prove(facts)?;
        if !facts.visible {
            return Err(Fault::NotVisible);
        }
    }
    Ok(())
}

fn take_down<D: Desktop>(desktop: &mut D, marks: Vec<D::Mark>) {
    for mark in marks {
        desktop.destroy(mark);
    }
}
