//! What a stop must release: keys and buttons the engine still holds down.

use std::sync::mpsc;

/// The held input (keys, buttons, in-flight text) a stop must release.
pub trait Holds {
    /// Releases every hold and sends on `done` once all are up; dropping `done` unsent
    /// means a hold could not be released.
    fn release(&mut self, done: mpsc::Sender<()>);

    /// Whether [`Self::release`] knows what is down. Where it does not, whoever pressed has to release.
    fn are_kept(&self) -> bool {
        true
    }
}

/// No hold is outstanding.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoHolds;

impl Holds for NoHolds {
    fn release(&mut self, done: mpsc::Sender<()>) {
        let _ = done.send(());
    }

    fn are_kept(&self) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use crate::backend::Backend;

    struct Defaults;

    impl Backend for Defaults {}

    /// Every poll of the stop listener asks for the holds. A box of a type without a size
    /// allocates nothing.
    #[test]
    fn a_backend_without_holds_hands_them_out_for_free() {
        let holds = Defaults.holds();
        assert_eq!(std::mem::size_of_val(holds.as_ref()), 0);
    }
}
