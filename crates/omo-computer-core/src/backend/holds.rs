//! What a stop must release: keys and buttons the engine still holds down.

use std::sync::mpsc;

/// The held input (keys, buttons, in-flight text) a stop must release.
pub trait Holds {
    /// Releases every hold and sends on `done` once all are up; dropping `done` unsent
    /// means a hold could not be released.
    fn release(&mut self, done: mpsc::Sender<()>);
}

/// No hold is outstanding.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoHolds;

impl Holds for NoHolds {
    fn release(&mut self, done: mpsc::Sender<()>) {
        let _ = done.send(());
    }
}
