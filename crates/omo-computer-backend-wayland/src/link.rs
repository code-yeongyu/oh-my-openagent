//! What the backend's threads share: which portal there is, its answers, the stop chord and
//! whether the displays changed. One lock covers all of it.

use std::collections::HashMap;
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use rustix::event::{eventfd, EventfdFlags};
use rustix::fd::{BorrowedFd, OwnedFd};
use zbus::zvariant::OwnedValue;

pub type Results = HashMap<String, OwnedValue>;

/// The portal's own connection, as the bus told of it last.
#[derive(Debug, Default)]
enum Owner {
    #[default]
    Untold,
    Nobody,
    Is(String),
}

#[derive(Debug, Default)]
pub struct Shared {
    owner: Owner,
    /// Requests under way; `Some` once the portal answered.
    pub requests: HashMap<String, Option<(u32, Results)>>,
    /// The portal session of the stop chord, by its object path.
    pub session: Option<String>,
    /// The desktop listens for the stop chord.
    pub chord: bool,
    /// The user pressed it, and no poll has said so yet.
    pub stop: bool,
    /// The displays changed since the session last asked.
    pub screen_changed: bool,
}

impl Shared {
    #[must_use]
    pub fn portal(&self) -> Option<&str> {
        match &self.owner {
            Owner::Is(owner) => Some(owner),
            Owner::Untold | Owner::Nobody => None,
        }
    }

    /// A call was answered by `owner`. What the bus tells of the name is newer, and stands.
    pub fn answered_by(&mut self, owner: &str) {
        if matches!(self.owner, Owner::Untold) {
            self.owner = Owner::Is(owner.to_owned());
        }
    }

    /// The portal's name went to `owner`, or to nobody. Nothing the last one promised holds.
    pub fn portal_is_now(&mut self, owner: Option<&str>) {
        self.owner = owner.map_or(Owner::Nobody, |owner| Owner::Is(owner.to_owned()));
        self.forget_session();
    }

    /// Drops the session and the chord with it; answers its path.
    pub fn forget_session(&mut self) -> Option<String> {
        self.chord = false;
        self.session.take()
    }
}

pub struct Link {
    shared: Mutex<Shared>,
    changed: Condvar,
    wake: OwnedFd,
}

impl Link {
    /// # Errors
    /// The process is out of file descriptors.
    pub fn new() -> std::io::Result<Self> {
        Ok(Self {
            shared: Mutex::default(),
            changed: Condvar::new(),
            wake: eventfd(0, EventfdFlags::CLOEXEC | EventfdFlags::NONBLOCK)?,
        })
    }

    pub fn lock(&self) -> MutexGuard<'_, Shared> {
        self.shared.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Changes the shared state and tells every call that waits on it.
    pub fn update<T>(&self, change: impl FnOnce(&mut Shared) -> T) -> T {
        let result = change(&mut self.lock());
        self.changed.notify_all();
        result
    }

    /// Wakes the thread that polls [`Self::woken`]. A full counter is already a wake-up.
    pub fn wake(&self) {
        let _ = rustix::io::write(&self.wake, &1_u64.to_ne_bytes());
    }

    #[must_use]
    pub fn woken(&self) -> BorrowedFd<'_> {
        rustix::fd::AsFd::as_fd(&self.wake)
    }

    pub fn clear_wake(&self) {
        let _ = rustix::io::read(&self.wake, &mut [0_u8; 8]);
    }

    /// Waits until `ready` answers, or `None` at the deadline.
    pub fn wait<T>(
        &self,
        deadline: Instant,
        mut ready: impl FnMut(&mut Shared) -> Option<T>,
    ) -> Option<T> {
        let mut shared = self.lock();
        loop {
            if let Some(value) = ready(&mut shared) {
                return Some(value);
            }
            let left = deadline.checked_duration_since(Instant::now())?;
            (shared, _) = self
                .changed
                .wait_timeout(shared, left)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }
}
