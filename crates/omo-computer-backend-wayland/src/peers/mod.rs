//! The desktop's side of every protocol the backend speaks: a private session bus with a scripted
//! portal, an accessibility bus and a Wayland compositor. They speak the real protocols over real
//! sockets, and they are not a desktop: what they prove is this side of the wire only.

pub mod accessibility;
pub mod bus;
pub mod compositor;
pub mod portal;
pub mod sway;

use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// Longer than any wait that is not a hang.
const HANG: Duration = Duration::from_secs(20);

/// A value that threads change and tests wait on.
#[derive(Default)]
pub struct Watched<T>(Mutex<T>, Condvar);

impl<T> Watched<T> {
    pub fn new(value: T) -> Self {
        Self(Mutex::new(value), Condvar::new())
    }

    pub fn lock(&self) -> MutexGuard<'_, T> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn change<R>(&self, change: impl FnOnce(&mut T) -> R) -> R {
        let result = change(&mut self.lock());
        self.1.notify_all();
        result
    }

    /// Waits for `ready`, and fails the test when it never comes.
    pub fn wait(&self, what: &str, ready: impl Fn(&T) -> bool) -> MutexGuard<'_, T> {
        let (value, waited) = self
            .1
            .wait_timeout_while(self.lock(), HANG, |value| !ready(value))
            .unwrap_or_else(PoisonError::into_inner);
        assert!(!waited.timed_out(), "never happened: {what}");
        value
    }
}
