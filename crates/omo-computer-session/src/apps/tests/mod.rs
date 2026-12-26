//! App handles on the fake desktop: what one call takes, what ends a handle, and what a refused or
//! released call leaves behind. The two-session legs share one RUNTIME root.

use std::path::Path;
use std::sync::Arc;

use omo_computer_backend_fake::{
    fixtures_dir, FakeBackend, FakeClock, FakeMethod, FakeScenario, RecordingSink, StopPathScript,
};
use omo_computer_core::backend::{Backend, BackendResult, WindowFilter, WindowList};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::paths::Roots;
use omo_computer_core::results::AppHandle;
use omo_computer_safety::protected::{Os, ProtectedTable};
use omo_computer_safety::Guard;
use serde_json::{json, Value};

use crate::{Refused, Session};

mod get;
mod handle;
mod replaced;

struct Desk {
    session: Session,
    fake: FakeBackend,
    sink: RecordingSink,
    clock: FakeClock,
}

fn params<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("params")
}

fn desk(extra: &Value, root: Option<&Path>) -> Desk {
    let guard = Guard::in_memory();
    desk_under(guard, extra, root)
}

fn desk_under(guard: Guard, extra: &Value, root: Option<&Path>) -> Desk {
    let text = std::fs::read_to_string(fixtures_dir().join("v3-apps.json")).expect("fixture");
    let mut scenario: Value = serde_json::from_str(&text).expect("scenario");
    for (key, value) in extra.as_object().expect("an object") {
        scenario[key] = value.clone();
    }
    let sink = RecordingSink::default();
    let clock = FakeClock::default();
    let backend = FakeBackend::with_parts(
        FakeScenario::from_value(&scenario).expect("scenario"),
        clock.clone(),
        sink.clone(),
    )
    .with_stop_path(StopPathScript::Live);
    let fake = backend.handle();
    let session = match root {
        Some(root) => Session::for_roots(
            Box::new(backend),
            &Roots {
                state: root.join("state"),
                runtime: root.join("runtime"),
            },
        ),
        None => Session::with_guard(Box::new(backend), guard),
    };
    let reads = clock.clone();
    let mut session = session.with_clock(Arc::new(move || reads.now_ms()));
    session
        .open(params(json!({ "reportMode": "object" })))
        .expect("open");
    session.stop_path_start(params(json!({})));
    Desk {
        session,
        fake,
        sink,
        clock,
    }
}

impl Desk {
    /// Sessions of one machine read one clock. Reads cost time, so the other one catches up.
    fn catch_up_with(&self, other: &Self) {
        let behind = other.clock.now_ms() - self.clock.now_ms();
        self.clock.advance(behind);
    }

    fn get(&mut self, request: Value) -> Result<AppHandle, Refused> {
        self.session.bind_target(None).expect("no target");
        self.session.get_app(params(request))
    }

    fn type_on(&mut self, target: &str) -> Result<(), Refused> {
        let mut target = target.to_owned();
        self.session.bind_target(Some(&mut target))?;
        self.session
            .type_text(params(json!({ "target": target, "text": "hi" })))
            .map(drop)
    }

    /// What reached the desktop, without the presence surface's own lines.
    fn effects(&self) -> Vec<String> {
        let mut lines = self.sink.lines();
        lines.retain(|line| !line.starts_with("presence "));
        lines
    }

    fn reserved(&mut self) -> Vec<String> {
        let control = &self.session.funnel.control;
        ["101", "102", "201", "202"]
            .into_iter()
            .filter(|id| control.reservations.mine(&control.token, id))
            .map(str::to_owned)
            .collect()
    }
}

fn why(refused: &Refused) -> (EngineCode, Option<Reason>) {
    refused
        .refusal
        .computer_code()
        .expect("every refusal has its error row");
    (refused.refusal.code, refused.refusal.reason)
}

fn window(id: &str, app: &str, pid: u32, focused: bool) -> Value {
    json!({ "id": id, "title": format!("{app} {id}"), "app": app, "pid": pid, "x": 0, "y": 0,
        "width": 800, "height": 600, "focused": focused, "elevated": null })
}

fn two_safari_windows() -> Value {
    let tree = |title: &str| json!({ "role": "window", "title": title });
    json!({
        "windows": [window("101", "Safari", 7, true), window("102", "Safari", 7, false)],
        "ax": { "101": tree("one"), "102": tree("two") },
        "apps": [],
    })
}

fn two_apps() -> Value {
    let tree = |title: &str| json!({ "role": "window", "title": title });
    json!({
        "windows": [window("101", "Notes", 7, true), window("201", "Mail", 8, false)],
        "ax": { "101": tree("one"), "201": tree("two") },
        "apps": [],
    })
}
