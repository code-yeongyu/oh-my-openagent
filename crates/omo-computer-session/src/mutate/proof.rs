//! What the reads after a send prove about it: the effect, the disposition and the evidence of its
//! report. A read that proves nothing says so; it never reads as done.

use omo_computer_core::ax::Seen;
use omo_computer_core::methods::Method;
use omo_computer_core::report::{
    completed_effect, Disposition, Effect, Evidence, ReportContext, Settle, VerbClass,
};

use super::act::Act;
use super::page::{Page, PageChange};
use crate::settle::Settled;
use crate::Session;

pub(super) struct Proof {
    pub(super) effect: Effect,
    pub(super) disposition: Disposition,
    pub(super) evidence: Vec<Evidence>,
}

fn unproven(disposition: Disposition, evidence: Vec<Evidence>) -> Proof {
    Proof {
        effect: Effect::Unverifiable,
        disposition,
        evidence,
    }
}

/// The value an element was given against the one it shows. `answered`: the write was acknowledged.
fn of_value(
    intended: &str,
    shown: Option<String>,
    baseline: Option<&str>,
    answered: bool,
) -> Proof {
    let unanswered = Disposition::UNCERTAIN_UNSAFE;
    let Some(shown) = shown else {
        let unread = if answered {
            Disposition::UNKNOWN
        } else {
            unanswered
        };
        return unproven(unread, Vec::new());
    };
    let has_moved = baseline.is_some_and(|before| before != shown);
    let equal = shown == intended;
    // Without an answer only a change proves that the write reached this element. One that shows what it
    // showed before, or showed what nobody could read, may hold the value while the write went elsewhere.
    let is_proven = answered || has_moved;
    // The requested value beside an equal one makes the read a receipt, which only a proven write has.
    let read = Evidence::value_readback(
        (is_proven || !equal).then(|| intended.to_owned()),
        Some(shown),
        baseline.map(str::to_owned),
    );
    if !is_proven {
        return unproven(unanswered, vec![read]);
    }
    let evidence = vec![read];
    Proof {
        effect: completed_effect(
            ReportContext::new(VerbClass::Value, None),
            &evidence,
            Settle::NotQuiet,
        ),
        disposition: if equal {
            Disposition::DELIVERED_VERIFIED
        } else {
            Disposition::DELIVERED_UNVERIFIED
        },
        evidence,
    }
}

fn of_page(verb: VerbClass, before: &Page, change: &PageChange) -> Proof {
    let (evidence, settle) = match change {
        PageChange::Shown(now) => (
            vec![Evidence::value_readback(
                None,
                Some(now.text()),
                Some(before.text()),
            )],
            Settle::NotQuiet,
        ),
        PageChange::Loaded(event) => (
            vec![Evidence::ax_notification(event.clone())],
            Settle::NotQuiet,
        ),
        PageChange::Absent => (Vec::new(), Settle::QuietSuspect),
        PageChange::Unknown => return unproven(Disposition::UNKNOWN, Vec::new()),
    };
    Proof {
        effect: completed_effect(ReportContext::new(verb, None), &evidence, settle),
        disposition: Disposition::DELIVERED_UNVERIFIED,
        evidence,
    }
}

impl Session {
    /// What `act` asked for, read after the settle, or what a Return did to the page.
    pub(super) fn prove(
        &mut self,
        (method, target): (Method, Option<&str>),
        act: Option<&Act<'_>>,
        turned: Option<&(Page, PageChange)>,
        settled: Option<&Settled>,
        answered: bool,
    ) -> Proof {
        if let Some(Act::SetValue {
            reference,
            value,
            baseline,
            ..
        }) = act
        {
            let shown = self.value_shown(target, reference, baseline.is_some());
            return of_value(value, shown, baseline.as_deref(), answered);
        }
        if let Some((before, change)) = turned {
            let verb = VerbClass::of(method).unwrap_or(VerbClass::Action);
            return of_page(verb, before, change);
        }
        Proof {
            effect: super::report::read_back(method, settled, self.backend.as_ref(), target),
            disposition: Disposition::DELIVERED_UNVERIFIED,
            evidence: Vec::new(),
        }
    }

    /// The value the element shows now, or `None` when it cannot be read. An element that never
    /// showed one (`had_value`) is not read as empty, and a secure one is not read at all.
    fn value_shown(
        &mut self,
        window: Option<&str>,
        reference: &str,
        had_value: bool,
    ) -> Option<String> {
        if self.funnel.secure.secure(self.backend.as_ref(), window) {
            return None;
        }
        let live = self
            .refs
            .resolve(reference, true, self.backend.ax_reader()?)
            .ok()?
            .live;
        if live.secure {
            return None;
        }
        match live.evidence.value {
            Seen::Known => live.value,
            Seen::Absent => had_value.then(String::new),
            Seen::Unknown => None,
        }
    }
}
