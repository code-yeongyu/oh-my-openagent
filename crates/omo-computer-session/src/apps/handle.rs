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

impl Taken {
    fn is_by(&self, call_id: &str) -> bool {
        self.call_id.as_deref() == Some(call_id)
    }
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
    created: Taken,
    /// The latest call that answered this handle again.
    repeated: Option<Taken>,
}

#[derive(Debug)]
pub(crate) struct Handles {
    /// Keeps the ids of two engine processes apart: a kernel variable outlives an engine.
    session: u64,
    next: u64,
    turn: Option<u64>,
    entries: Vec<Entry>,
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
            bound: None,
        }
    }
}

impl Handles {
    pub(super) fn enter_turn(&mut self, turn: Option<u64>) {
        if self.turn != turn {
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
        created: Taken,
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
            created,
            repeated: None,
        });
        id
    }

    pub(super) fn repeated(&mut self, id: &str, taken: Taken) {
        if let Some(entry) = self.entry(id) {
            entry.repeated = Some(taken);
        }
    }

    /// Drops the handle `call_id` created and names the windows it reserved, each with what this
    /// session held of it before.
    pub(super) fn release(&mut self, call_id: &str) -> Vec<(String, Option<Record>)> {
        let mut undone: Vec<_> = self
            .entries
            .extract_if(.., |entry| entry.created.is_by(call_id))
            .map(|entry| (entry.window, entry.created.before))
            .collect();
        for entry in &mut self.entries {
            if let Some(taken) = entry.repeated.take_if(|taken| taken.is_by(call_id)) {
                undone.push((entry.window.clone(), taken.before));
            }
        }
        undone
    }
}

/// An app answers to its display name and to its app key, in full.
pub(super) fn names(name: &str, app: &str, app_key: &str) -> bool {
    app.eq_ignore_ascii_case(name) || app_key.eq_ignore_ascii_case(name)
}
