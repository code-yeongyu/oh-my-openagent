//! The consent as it stands now. A source the host hands over may change while the engine runs: it is
//! read again before every call, between the units of a send and while a lease waits. A narrower view
//! ends what the wider one allowed. A wider one is only read: whatever ended stays ended.

use omo_computer_core::backend::{Backend, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::results::ConsentFault;
use omo_computer_safety::Guard;
use serde_json::Value;

use super::host::view_of;
use super::Control;
use crate::consent::{bind_scope, ConsentSource, ConsentView};
use crate::Session;

/// The user allows less than when the running call was admitted.
pub(crate) const WITHDRAWN: Refusal =
    Refusal::new(EngineCode::ControlRequired, Reason::AuthorityChanged);

/// What the host last handed over.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Handed {
    pub(super) raw: Option<Value>,
    pub(crate) fault: Option<ConsentFault>,
}

impl Handed {
    pub(super) fn view(&self) -> ConsentView {
        let mut view = view_of(self.raw.clone());
        view.tampered |= self.fault == Some(ConsentFault::Tampered);
        view
    }
}

impl Control {
    fn read_source(&mut self) -> Option<Handed> {
        Some(match self.consent_source.as_mut()?.read() {
            Ok(view) => Handed {
                raw: Some(view),
                fault: None,
            },
            Err(fault) => Handed {
                raw: None,
                fault: Some(fault),
            },
        })
    }

    /// Between the units of a send, where the consent in force cannot be replaced: whether the user
    /// has withdrawn something. A new stop chord is armed here, so that it stops this very send.
    pub(crate) fn is_consent_withdrawn(
        &mut self,
        guard: &mut Guard,
        backend: &mut dyn Backend,
    ) -> bool {
        let Some(now) = self.read_source().filter(|now| *now != self.handed) else {
            return false;
        };
        let view = now.view();
        if view.is_narrower_than(&self.handed.view()) {
            return true;
        }
        self.rearm_on(&view, guard, backend);
        false
    }
}

impl Session {
    /// Reads the consent from `source` from now on, whatever the backend says.
    pub fn set_consent_source(&mut self, source: Box<dyn ConsentSource>) {
        self.funnel.control.consent_source = Some(source);
        self.read_consent();
    }

    /// The consent in force: the source's, else the backend's own.
    pub(crate) fn read_consent(&mut self) -> Handed {
        let handed = self.funnel.control.read_source().unwrap_or_else(|| {
            let raw = self.backend.host_consent();
            Handed {
                fault: raw.is_none().then_some(ConsentFault::NotHandedOver),
                raw,
            }
        });
        self.funnel.control.handed.clone_from(&handed);
        handed
    }

    /// # Errors
    /// A scope name that binds to no app here.
    pub(super) fn bind_view(&mut self, handed: &Handed) -> Result<ConsentView, Refusal> {
        let mut view = handed.view();
        // A-IS-62 rev 5 (R70an C): a refused chord left the hand tampered under this consent.
        if self.funnel.control.chord_tamper.holds(handed.raw.as_ref()) {
            view.tampered = true;
        }
        if let Some(names) = &view.scope {
            let known: Vec<String> = self
                .backend
                .windows(&omo_computer_core::backend::WindowFilter::default())
                .map(|list| list.windows.into_iter().map(|w| w.app_key).collect())
                .unwrap_or_default();
            view.scope = Some(bind_scope(names, &known)?);
        }
        Ok(view)
    }

    /// Takes over what the user decided since the last look; `true` when something was withdrawn.
    pub(crate) fn follow_consent(&mut self) -> bool {
        if self.opened.is_none() || self.funnel.control.consent_source.is_none() {
            return false;
        }
        let before = self.funnel.control.handed.clone();
        let handed = self.read_consent();
        if handed == before {
            return false;
        }
        let is_narrower = handed.view().is_narrower_than(&before.view());
        // A scope that names no app of this desktop allows none.
        let view = self.bind_view(&handed).unwrap_or_else(|_| ConsentView {
            scope: Some(Vec::new()),
            ..handed.view()
        });
        if is_narrower {
            self.close_control();
            self.funnel.control.grant.revoke();
        }
        self.guard.set_allowed_apps(view.allowed_keys());
        self.funnel.control.guard_policy.hold &= view.foreground_input_lock;
        self.funnel.control.consent.change_view(view, is_narrower);
        self.rearm_on_changed_chord();
        is_narrower
    }
}
