//! The handles of one session's current turn.

use omo_computer_core::backend::Refusal;
use omo_computer_core::listing::{WindowIdentity, WindowInfo};

use crate::frames::random_u64;
use crate::reservation::Record;

/// Starts every handle, so no window id can be one.
pub(super) const PREFIX: &str = "app:";

/// What the user allowed when a handle was given out, as counters that only move forward.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Permissions {
    pub(super) consent: u64,
    pub(super) lost_grants: u64,
    pub(super) stop_epoch: u64,
}

/// What one call took: the window's reservation, over what this session held of it `before`.
#[derive(Debug)]
pub(super) struct Taken {
    pub(super) call_id: Option<String>,
    pub(super) before: Option<Record>,
}

/// A call that was answered with a handle and has not been given back.
#[derive(Debug)]
struct Holding {
    turn: Option<u64>,
    handle: String,
    window: String,
    taken: Taken,
}

#[derive(Debug)]
pub(super) struct Entry {
    pub(super) id: String,
    pub(super) window: String,
    pub(super) identity: WindowIdentity,
    /// The name the app was asked for by.
    asked: String,
    app: String,
    pub(super) app_key: String,
    pub(super) permissions: Permissions,
    pub(super) refused: Option<Refusal>,
}

#[derive(Debug)]
pub(crate) struct Handles {
    /// Keeps the ids of two engine processes apart: a kernel variable outlives an engine.
    session: u64,
    next: u64,
    turn: Option<u64>,
    entries: Vec<Entry>,
    /// Every call of this turn and the one before, oldest first. A call may be given back after the
    /// next turn began.
    holdings: Vec<Holding>,
    /// The handle the running request named.
    pub(super) bound: Option<String>,
}

impl Default for Handles {
    fn default() -> Self {
        Self {
            session: random_u64(),
            next: 1,
            turn: None,
            entries: Vec::new(),
            holdings: Vec::new(),
            bound: None,
        }
    }
}

impl Handles {
    pub(super) fn enter_turn(&mut self, turn: Option<u64>) {
        if self.turn != turn {
            self.holdings.retain(|holding| holding.turn == self.turn);
            self.turn = turn;
            self.entries.clear();
        }
    }

    pub(super) fn entry(&mut self, id: &str) -> Option<&mut Entry> {
        self.entries.iter_mut().find(|entry| entry.id == id)
    }

    /// The turn's handles for `name` that no use refused, on `window` when the caller chose one.
    pub(super) fn of_app(&self, name: &str, window: Option<&str>) -> Vec<String> {
        self.standing(|entry| {
            (entry.asked.eq_ignore_ascii_case(name) || names(name, &entry.app, &entry.app_key))
                && window.is_none_or(|id| id == entry.window)
        })
    }

    /// The same for a window, whatever name its app was asked for by.
    pub(super) fn of_window(&self, window: &str) -> Vec<String> {
        self.standing(|entry| entry.window == window)
    }

    fn standing(&self, fits: impl Fn(&Entry) -> bool) -> Vec<String> {
        self.entries
            .iter()
            .filter(|entry| entry.refused.is_none() && fits(entry))
            .map(|entry| entry.id.clone())
            .collect()
    }

    pub(super) fn create(
        &mut self,
        asked: &str,
        window: &WindowInfo,
        permissions: Permissions,
        taken: Taken,
    ) -> String {
        let id = format!("{PREFIX}{:016x}.{}", self.session, self.next);
        self.next += 1;
        self.entries.push(Entry {
            id: id.clone(),
            window: window.id.clone(),
            identity: window.identity.clone(),
            asked: asked.to_owned(),
            app: window.app.clone(),
            app_key: window.app_key.clone(),
            permissions,
            refused: None,
        });
        self.answered(&id, &window.id, taken);
        id
    }

    /// A call was answered with the handle `id` on `window`.
    pub(super) fn answered(&mut self, id: &str, window: &str, taken: Taken) {
        self.holdings.push(Holding {
            turn: self.turn,
            handle: id.to_owned(),
            window: window.to_owned(),
            taken,
        });
    }

    /// Forgets the call `call_id` and the handle nobody else was answered with. When no later call
    /// reserved the same window, names it with what this session held of it before.
    pub(super) fn release(&mut self, call_id: &str) -> Option<(String, Option<Record>)> {
        let is_released = |holding: &Holding| holding.taken.call_id.as_deref() == Some(call_id);
        let index = self.holdings.iter().position(is_released)?;
        let Holding {
            handle,
            window,
            taken: Taken { before, .. },
            ..
        } = self.holdings.remove(index);
        if self.holdings.iter().all(|holding| holding.handle != handle) {
            self.entries.retain(|entry| entry.id != handle);
        }
        let mut later = self.holdings.iter_mut().skip(index);
        match later.find(|holding| holding.window == window) {
            // Undoing the later call now has to undo this one as well.
            Some(holding) => {
                holding.taken.before = before;
                None
            }
            None => Some((window, before)),
        }
    }
}

/// An app answers to its display name and to its app key, in full.
pub(super) fn names(name: &str, app: &str, app_key: &str) -> bool {
    app.eq_ignore_ascii_case(name) || app_key.eq_ignore_ascii_case(name)
}
