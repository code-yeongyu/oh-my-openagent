//! Lease visit and restore ownership: only a verified activation advances `expected`, and a
//! restore that still writes a component reports the restore, never `UserMovedOn`.
use omo_computer_core::backend::foreground::{Foreground, Origin, Visit};
use omo_computer_core::backend::{Backend, BackendResult};
use omo_computer_core::error::EngineCode;
use omo_computer_core::report::FocusRestoration as Status;

use super::origin::Lease;
use super::Control;

struct Scripted {
    origin: Origin,
    entered: bool,
    after_enter: Option<Origin>,
    visit: Visit,
    restore: BackendResult<Origin>,
    restored: Option<(Origin, Origin)>,
}

struct ScriptedBackend(Scripted);

impl Backend for ScriptedBackend {
    fn foreground(&mut self) -> Option<&mut dyn Foreground> {
        Some(&mut self.0)
    }
}

impl Foreground for Scripted {
    fn origin(&mut self) -> BackendResult<Origin> {
        if self.entered {
            if let Some(after) = self.after_enter.take() {
                self.origin = after;
            }
        }
        Ok(self.origin.clone())
    }

    fn enter(&mut self, _window: &str) -> BackendResult<Visit> {
        self.entered = true;
        Ok(Visit {
            pid: self.visit.pid,
            space: self.visit.space.clone(),
        })
    }

    fn restore(&mut self, observed: &Origin, desired: &Origin) -> BackendResult<Origin> {
        self.restored = Some((observed.clone(), desired.clone()));
        self.restore.clone()
    }
}

fn origin(front: Option<&str>, pid: Option<u32>, spaces: &[(&str, &str)]) -> Origin {
    Origin {
        front_window: front.map(str::to_owned),
        key_pid: pid,
        pointer: None,
        spaces: spaces
            .iter()
            .map(|(display, space)| ((*display).to_owned(), (*space).to_owned()))
            .collect(),
    }
}

fn backend(origin: Origin, restore: BackendResult<Origin>) -> ScriptedBackend {
    ScriptedBackend(Scripted {
        origin,
        entered: false,
        after_enter: None,
        visit: Visit {
            pid: 0,
            space: None,
        },
        restore,
        restored: None,
    })
}

#[test]
fn visit_does_not_advance_expected_for_an_unverified_activation() {
    let before = origin(Some("1"), Some(4242), &[]);
    let after_enter = origin(Some("2"), Some(43), &[]);
    let mut backend = ScriptedBackend(Scripted {
        origin: before.clone(),
        entered: false,
        after_enter: Some(after_enter),
        visit: Visit {
            pid: 99,
            space: None,
        },
        restore: Ok(before.clone()),
        restored: None,
    });
    let mut control = Control {
        lease: Some(Lease::for_test(before.clone(), before.clone())),
        ..Control::default()
    };
    let refused = control
        .visit(&mut backend, Some("2"))
        .expect_err("the key pid does not verify");
    assert_eq!(refused.code, EngineCode::SpaceUnsupported);
    assert_eq!(
        control.lease.expect("lease").expected(),
        &before,
        "an unverified activation must not advance expected"
    );
}

/// Moving only the pointer, or only another display's Space, is the user at work all the same.
#[test]
fn anything_the_user_moved_during_a_verified_activation_yields() {
    let before = origin(Some("1"), Some(4242), &[("1", "A"), ("2", "X")]);
    let arrived = origin(Some("2"), Some(43), &[("1", "B"), ("2", "X")]);
    let mut pointed = arrived.clone();
    pointed.pointer = Some(omo_computer_core::params::Point { x: 5.0, y: 5.0 });
    let mut switched = arrived.clone();
    switched.spaces.insert("2".to_owned(), "Y".to_owned());
    for (after_enter, is_moved) in [(arrived, false), (pointed, true), (switched, true)] {
        let mut scripted = backend(before.clone(), Ok(before.clone()));
        scripted.0.after_enter = Some(after_enter.clone());
        scripted.0.visit = Visit {
            pid: 43,
            space: Some(("1".to_owned(), "B".to_owned())),
        };
        let mut control = Control {
            lease: Some(Lease::for_test(before.clone(), before.clone())),
            ..Control::default()
        };
        let visited = control.visit(&mut scripted, Some("2"));
        let refused = visited.err().map(|refusal| refusal.code);
        let expected = is_moved.then_some(EngineCode::UserIntervened);
        assert_eq!(refused, expected, "{after_enter:?}");
    }
}

#[test]
fn a_focus_restore_reports_the_restore_it_makes() {
    let original = origin(Some("1"), Some(4242), &[]);
    let expected = origin(Some("2"), Some(4343), &[]);
    let observed = origin(Some("3"), Some(4343), &[]);
    let after = origin(Some("3"), Some(4242), &[]);
    let mut backend = backend(observed.clone(), Ok(after));
    let restored = Lease::for_test(original, expected).restore(&mut backend);
    assert_eq!(restored.focus, Some(Status::Restored));
    let (seen, desired) = backend.0.restored.expect("surface restore ran");
    assert_eq!(seen, observed);
    assert_eq!(
        desired.front_window.as_deref(),
        Some("3"),
        "the user's front window stays"
    );
    assert_eq!(desired.key_pid, Some(4242), "the owned key pid is restored");
}

#[test]
fn a_focus_restore_failure_is_not_masked_by_user_moved_on() {
    let original = origin(Some("1"), Some(4242), &[]);
    let expected = origin(Some("2"), Some(4343), &[]);
    let observed = origin(Some("3"), Some(4343), &[]);
    let mut backend = backend(observed.clone(), Ok(observed.clone()));
    let restored = Lease::for_test(original, expected).restore(&mut backend);
    assert_eq!(restored.focus, Some(Status::Failed));
}

#[test]
fn a_user_moved_focus_with_nothing_left_to_restore_is_user_moved_on() {
    let original = origin(Some("1"), Some(4242), &[]);
    let expected = origin(Some("2"), Some(4242), &[]);
    let observed = origin(Some("3"), Some(4242), &[]);
    let mut backend = backend(observed.clone(), Ok(observed.clone()));
    let restored = Lease::for_test(original, expected).restore(&mut backend);
    assert_eq!(restored.focus, Some(Status::UserMovedOn));
    assert!(backend.0.restored.is_none(), "nothing was restored");
}

#[test]
fn a_space_restore_is_reported_when_another_display_was_user_moved() {
    let original = origin(Some("1"), Some(4242), &[("1", "A"), ("2", "D")]);
    let expected = origin(Some("1"), Some(4242), &[("1", "B"), ("2", "E")]);
    let observed = origin(Some("1"), Some(4242), &[("1", "C"), ("2", "E")]);
    let restored_origin = origin(Some("1"), Some(4242), &[("1", "C"), ("2", "D")]);
    for (after, status) in [
        (restored_origin, Status::Restored),
        (observed.clone(), Status::Failed),
    ] {
        let mut backend = backend(observed.clone(), Ok(after));
        let restored = Lease::for_test(original.clone(), expected.clone()).restore(&mut backend);
        assert_eq!(restored.space, Some(status));
        let (_, desired) = backend.0.restored.expect("surface restore ran");
        assert_eq!(desired.spaces["1"], "C", "the user's space stays");
        assert_eq!(desired.spaces["2"], "D", "the owned space is restored");
    }
}
