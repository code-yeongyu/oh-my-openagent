//! Consent in the session (Loop 10; `design/d-safety.md` '## Approval and consent'): the
//! per-call tier, the per-app scope keyed by bundle id / AUMID / `WM_CLASS` with the denied-app
//! table, the code-identity binding of every per-app entry, denial memory and the per-app stop.
//! The foreground grant and its lease are `crate::grant` and `crate::lease`.

mod admission;
mod denied;
mod file;
mod identity;
mod memory;
mod reading;
mod scope;
mod seal;
mod tier;
mod view;

#[cfg(test)]
mod tests;

pub use admission::{EvalAdmission, EvalOperation, EvalRequest};
pub use denied::{denied_app_seeds, is_denied_app};
pub use file::{ConsentFile, ConsentSource};
pub use identity::{Binding, BoundIdentity, IdentityChanged, IDENTITY_UNAVAILABLE};
pub use memory::{Memory, Part};
pub use scope::{bind_scope, UNBOUND_SCOPE};
pub use tier::{covers, Tier};
pub use view::{default_stop_hotkey, AppEntry, Apps, ConsentView, ForegroundPolicy, StopChord};

use omo_computer_core::backend::Backend;
use omo_computer_core::listing::WindowInfo;
use omo_computer_safety::gate::verdicts::ConsentRefusal;
use omo_computer_safety::protected::Os;
use omo_computer_safety::AppRef;
use serde_json::{json, Value};

use crate::mutate::LOCAL_HAND;

/// The app a call lands in, as its target resolved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppTarget {
    pub app_key: String,
    pub bound: BoundIdentity,
}

impl From<AppRef<'_>> for AppTarget {
    fn from(app: AppRef<'_>) -> Self {
        Self {
            app_key: app.key.to_owned(),
            bound: BoundIdentity::new(app.path.map(str::to_owned), app.identity.cloned()),
        }
    }
}

impl AppTarget {
    /// The app that owns `window`.
    pub(crate) fn owner_of(backend: &dyn Backend, window: &WindowInfo) -> Self {
        let pid = window.identity.pid;
        Self {
            app_key: window.app_key.clone(),
            bound: BoundIdentity::new(backend.executable_path(pid), backend.code_identity(pid)),
        }
    }
}

/// A consent refusal and the members it carries on the wire (`app`, `identity`).
#[derive(Debug, Clone, PartialEq)]
pub struct Denial {
    pub refusal: ConsentRefusal,
    pub detail: Option<Value>,
}

impl Denial {
    const fn bare(refusal: ConsentRefusal) -> Self {
        Self {
            refusal,
            detail: None,
        }
    }

    fn on(refusal: ConsentRefusal, app: &AppTarget) -> Self {
        Self {
            refusal,
            detail: Some(json!({ "app": app.app_key })),
        }
    }
}

/// An admitted call and how its app entry was bound (`identity_unavailable` rides the report).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Admission {
    pub binding: Option<Binding>,
}

/// The consent of one hand in one session.
#[derive(Debug, Clone)]
pub struct Consent {
    view: ConsentView,
    hand: String,
    os: Os,
    memory: Memory,
    approvals: Vec<AppEntry>,
    /// Counts every change of what this consent admits.
    revision: u64,
}

impl Default for Consent {
    fn default() -> Self {
        Self::new(ConsentView::default(), LOCAL_HAND, Os::host())
    }
}

impl Consent {
    #[must_use]
    pub fn new(view: ConsentView, hand: &str, os: Os) -> Self {
        Self {
            view,
            hand: hand.to_owned(),
            os,
            memory: Memory::default(),
            approvals: Vec::new(),
            revision: 0,
        }
    }

    #[must_use]
    pub const fn view(&self) -> &ConsentView {
        &self.view
    }

    /// The user decided anew. What was approved or denied in this session stays, except an approval
    /// the user may have taken back.
    pub(crate) fn change_view(&mut self, view: ConsentView, is_narrower: bool) {
        self.revision += 1;
        if is_narrower {
            self.approvals.clear();
        }
        self.view = view;
    }

    #[must_use]
    pub const fn revision(&self) -> u64 {
        self.revision
    }

    #[must_use]
    pub fn hand(&self) -> &str {
        &self.hand
    }

    /// The host's prompt for `part` was denied (on `app`, for the app-scope and per-app parts).
    pub fn record_denial(&mut self, part: Part, app: Option<&AppTarget>) {
        self.revision += 1;
        self.memory.deny(part, app);
    }

    #[must_use]
    pub fn is_denied(&self, part: Part, app: Option<&AppTarget>) -> bool {
        self.memory.is_denied(part, app)
    }

    /// The presence surface's "Stop computer use in <app>".
    pub fn stop_app(&mut self, app: &AppTarget) {
        self.revision += 1;
        self.memory.stop_app(app);
    }

    /// Escape during a foreground lease: `app` is stopped, or every foreground call when the
    /// lease named no app.
    pub(crate) fn stop_foreground(&mut self, app: Option<&AppTarget>) {
        match app {
            Some(app) => self.stop_app(app),
            None => {
                self.revision += 1;
                self.memory.stop_foreground();
            }
        }
    }

    pub(crate) const fn is_foreground_stopped(&self) -> bool {
        self.memory.is_foreground_stopped()
    }

    /// Whether a stop covers a foreground call on `app`. A desktop or display call cannot show
    /// that it misses a stopped app, so any stopped app covers it.
    pub(crate) fn foreground_stopped(&self, app: Option<&AppTarget>) -> bool {
        self.is_foreground_stopped()
            || app.map_or_else(
                || self.memory.has_stopped_app(),
                |app| self.memory.is_stopped(app),
            )
    }

    /// A newer user message: denial memory and per-app stops end.
    pub fn user_message(&mut self) {
        self.revision += 1;
        self.memory.user_message();
    }

    /// The user approved `app` (again) in the host: the entry is re-bound to what it reads now.
    pub fn approve_app(&mut self, app: &AppTarget) {
        self.revision += 1;
        self.approvals
            .retain(|entry| !entry.app_key.eq_ignore_ascii_case(&app.app_key));
        self.approvals.push(AppEntry {
            app_key: app.app_key.clone(),
            bound: app.bound.clone(),
        });
    }

    /// Consent for an exec call: tamper and the per-tool switch, the tier, then the app.
    ///
    /// # Errors
    /// The first consent refusal, with nothing sent.
    pub fn admit_exec(&self, app: Option<&AppTarget>) -> Result<Admission, Denial> {
        if self.view.tampered {
            return Err(Denial::bare(ConsentRefusal::Tampered));
        }
        // A-IS-62 rev 5 (R70an B, interim shape): a view that does not carry stopHotkey leaves the
        // configured chord unreadable, so every exec is refused, fail-closed.
        if self.view.stop_hotkey.is_none() {
            return Err(Denial::bare(ConsentRefusal::Tampered));
        }
        if !self.view.computer_use {
            return Err(Denial::bare(ConsentRefusal::ConsentOff));
        }
        if !self.view.full_access && !covers(&self.view.grants, Tier::Exec, &self.hand) {
            let denied = self.is_denied(Part::Tier, None);
            return Err(Denial::bare(if denied {
                ConsentRefusal::DeniedThisTurn
            } else {
                ConsentRefusal::TierMissing
            }));
        }
        self.admit_app(app)
    }

    /// Consent for a window-targeted read: the denied-app table and the scope refuse it exactly
    /// as an exec (a desktop or display read is not app-scoped). A stop and a changed binary only
    /// keep input out: after either, looking is how the agent learns what became of the window.
    ///
    /// # Errors
    /// `app_scope` or `denied_app`, with nothing returned.
    pub fn admit_read(&self, app: Option<&AppTarget>) -> Result<(), Denial> {
        app.map_or(Ok(()), |app| {
            self.refuse_denied(app)?;
            self.refuse_outside_scope(app)
        })
    }

    fn admit_app(&self, app: Option<&AppTarget>) -> Result<Admission, Denial> {
        let Some(app) = app else {
            return Ok(Admission { binding: None });
        };
        self.refuse_denied(app)?;
        if self.memory.is_stopped(app) {
            return Err(Denial::on(ConsentRefusal::UserStopped, app));
        }
        let binding = self.check_identity(app)?;
        self.refuse_outside_scope(app)?;
        Ok(Admission { binding })
    }

    fn refuse_denied(&self, app: &AppTarget) -> Result<(), Denial> {
        if is_denied_app(self.os, &app.app_key) && self.view.approved(&app.app_key).is_none() {
            return Err(Denial::on(ConsentRefusal::DeniedApp, app));
        }
        if self
            .view
            .apps
            .deny
            .iter()
            .any(|key| key.eq_ignore_ascii_case(&app.app_key))
        {
            return Err(Denial::on(ConsentRefusal::DeniedApp, app));
        }
        Ok(())
    }

    fn refuse_outside_scope(&self, app: &AppTarget) -> Result<(), Denial> {
        if let Some(scope) = &self.view.scope {
            if !scope
                .iter()
                .any(|key| key.eq_ignore_ascii_case(&app.app_key))
            {
                let denied = self.is_denied(Part::AppScope, Some(app));
                return Err(Denial::on(
                    if denied {
                        ConsentRefusal::DeniedThisTurn
                    } else {
                        ConsentRefusal::AppScope
                    },
                    app,
                ));
            }
        }
        Ok(())
    }

    fn check_identity(&self, app: &AppTarget) -> Result<Option<Binding>, Denial> {
        let approved = self
            .approvals
            .iter()
            .rev()
            .find(|entry| entry.app_key.eq_ignore_ascii_case(&app.app_key))
            .or_else(|| self.view.approved(&app.app_key));
        let Some(approved) = approved else {
            return Ok(None);
        };
        let unbound = approved.bound.is_unbound();
        approved.bound.check(&app.bound).map(Some).map_err(|changed| Denial {
            refusal: ConsentRefusal::IdentityChanged,
            detail: Some(json!({
                "app": app.app_key,
                "identity": {
                    "approved": if unbound { json!("unbound") } else { json!(changed.approved) },
                    "observed": changed.observed,
                },
            })),
        })
    }
}
