//! The real session over the backend: what a caller is told, and what is left after it.

use omo_computer_core::paths::Roots;
use omo_computer_session::{Refused, Session};
use serde::de::DeserializeOwned;
use serde_json::json;

use super::*;
use crate::portal::shortcuts::STOP;

/// The strict input guard's answer: nothing here withholds the user's own input from a lease.
const NO_LISTENER: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::NoListener);
/// Everything the desktop is ever asked for. There is no keyboard among it.
const ONLY_THE_CHORD: [&str; 2] = [
    "CreateSession shortcuts",
    "BindShortcuts omo-computer-stop CTRL+ALT+SHIFT+Escape",
];

fn read<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("parameters")
}

struct Run {
    session: Session,
    rig: Rig,
    link: Arc<Link>,
    _roots: tempfile::TempDir,
}

/// A session with the user's consent, an armed stop chord and, when `granted`, the foreground.
fn run(script: Script, granted: bool) -> Run {
    let mut rig = rig_with(script, true);
    let empty = WaylandBackend::with(None, None, None);
    let mut backend = std::mem::replace(&mut rig.backend, empty);
    let link = Arc::clone(&backend.seat.as_ref().expect("a seat").link);
    backend.consent = Some(json!({ "stopHotkey": null }));
    let dir = tempfile::tempdir().expect("directories");
    let roots = Roots {
        state: dir.path().join("state"),
        runtime: dir.path().join("run"),
    };
    let mut session = Session::for_roots(Box::new(backend), &roots);
    session
        .open(read(json!({ "reportMode": "object" })))
        .expect("open");
    session.stop_path_start(read(json!({})));
    if granted {
        session.control_grant(read(json!({ "reason": "test" })));
    }
    Run {
        session,
        rig,
        link,
        _roots: dir,
    }
}

impl Run {
    fn type_into(&mut self, target: &str, text: &str) -> Result<Value, Refused> {
        let request = json!({ "target": target, "text": text });
        let reply = self.session.type_text(read(request))?;
        Ok(serde_json::to_value(reply).expect("a report"))
    }

    fn refuses_typing_unasked(&mut self, target: &str) {
        let refused = self.type_into(target, "abc").expect_err("no input guard");
        assert_eq!(refused.refusal, NO_LISTENER, "{target}");
        assert_eq!(refused.stamps.delivered, None, "{target}");
        assert!(!self.session.holds_lease(), "{target}");
        assert_eq!(self.rig.calls(), ONLY_THE_CHORD, "{target}");
        self.rig.only_the_chord_is_open();
    }
}

#[test]
fn a_granted_foreground_types_nothing_and_asks_nothing() {
    for target in ["desktop", NOTES] {
        run(Script::default(), true).refuses_typing_unasked(target);
    }
}

/// The guard is what is missing, and no grant would bring one.
#[test]
fn an_ungranted_foreground_is_refused_without_asking_for_the_grant() {
    run(Script::default(), false).refuses_typing_unasked("desktop");
}

#[test]
fn a_window_is_never_typed_into_behind_the_users_back() {
    let mut ungranted = run(Script::default(), false);
    let refused = ungranted.type_into(NOTES, "abc").expect_err("no grant");
    assert_eq!(refused.refusal, NO_TARGETING);
    assert_eq!(refused.detail, None, "no call leads further");
    assert_eq!(ungranted.rig.calls(), ONLY_THE_CHORD);
    run(Script::default(), true).refuses_typing_unasked(MAIL);
}

#[test]
fn a_click_is_refused_before_the_user_is_asked_for_anything() {
    let mut picture = std::io::Cursor::new(Vec::new());
    image::RgbaImage::new(28, 10)
        .write_to(&mut picture, image::ImageFormat::Png)
        .expect("png");
    let script = Script {
        picture: picture.into_inner(),
        ..Script::default()
    };
    let mut run = run(script, true);
    run.session
        .capture(read(json!({ "target": "desktop" })))
        .expect("a picture");
    let click = run
        .session
        .click(read(json!({ "target": "desktop", "x": 5, "y": 5 })));
    let refused = click.expect_err("no input guard");
    assert_eq!(refused.refusal, NO_LISTENER);
    assert_eq!(run.rig.count("CreateSession keyboard"), 0);
}

#[test]
fn the_stop_chord_suspends_the_session() {
    let mut run = run(Script::default(), true);
    run.refuses_typing_unasked("desktop");
    run.rig.portal.press(STOP);
    heard(&run.link, "the press", |shared| shared.stop);
    let refused = run.type_into("desktop", "b").expect_err("stopped");
    let suspended = Refusal::new(EngineCode::Suspended, Reason::Hotkey);
    assert_eq!(refused.refusal, suspended);
    run.rig.only_the_chord_is_open();
}

#[test]
fn a_closed_session_keeps_only_its_stop_chord_and_an_ended_engine_nothing() {
    let mut run = run(Script::default(), true);
    run.refuses_typing_unasked("desktop");
    run.session.close().expect("closes");
    run.rig.only_the_chord_is_open();
    drop(run.session);
    run.rig.nothing_is_open();
}
