//! The handles of one session's current turn.

use omo_computer_core::backend::Refusal;
use omo_computer_core::listing::{WindowIdentity, WindowInfo};

use crate::frames::random_u64;

/// Starts every handle, so no window id can be one.
pub(super) const PREFIX: &str = "app:";

/// What the user allowed when a handle was given out, as counters that only move forward.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Permissions {
    pub(super) consent: u64,
    pub(super) grant: u64,
    pub(super) stop_epoch: u64,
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
    created_by: Option<String>,
    reserved_by: Option<String>,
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

    /// The turn's usable handle for `name`, on `window` when the caller chose one.
    pub(super) fn of_app(&self, name: &str, window: Option<&str>) -> Option<&Entry> {
        self.entries.iter().find(|entry| {
            entry.refused.is_none()
                && (entry.asked.eq_ignore_ascii_case(name)
                    || names(name, &entry.app, &entry.app_key))
                && window.is_none_or(|id| id == entry.window)
        })
    }

    pub(super) fn create(
        &mut self,
        asked: &str,
        window: &WindowInfo,
        permissions: Permissions,
        call_id: Option<&str>,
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
            created_by: call_id.map(str::to_owned),
            reserved_by: call_id.map(str::to_owned),
        });
        id
    }

    pub(super) fn reserved(&mut self, id: &str, call_id: Option<&str>) {
        if let Some(entry) = self.entry(id) {
            entry.reserved_by = call_id.map(str::to_owned);
        }
    }

    /// Drops the handle `call_id` created and names the windows it reserved.
    pub(super) fn release(&mut self, call_id: &str) -> Vec<String> {
        let by = |call: &Option<String>| call.as_deref() == Some(call_id);
        let windows = self
            .entries
            .iter()
            .filter(|entry| by(&entry.reserved_by))
            .map(|entry| entry.window.clone())
            .collect();
        self.entries.retain(|entry| !by(&entry.created_by));
        windows
    }
}

/// An app answers to its display name and to its app key, in full.
pub(super) fn names(name: &str, app: &str, app_key: &str) -> bool {
    app.eq_ignore_ascii_case(name) || app_key.eq_ignore_ascii_case(name)
}
