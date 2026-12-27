//! `session.open` refusals on the real engine process: a refused open leaves the session closed,
//! later clicks and captures are refused, and a later successful open works.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Mutex, PoisonError};

use serde_json::{json, Value};

static SPAWN: Mutex<()> = Mutex::new(());

struct Engine {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
    sink: PathBuf,
}

impl Engine {
    fn start(runtime: &Path, scenario: &Path) -> Self {
        let spawning = SPAWN.lock().unwrap_or_else(PoisonError::into_inner);
        let mut child = Command::new(env!("CARGO_BIN_EXE_omo-computer-engine"))
            .arg("--stdio")
            .env_clear()
            .env("HOME", runtime)
            .env("OMO_COMPUTER_BACKEND", "fake")
            .env("OMO_COMPUTER_RUNTIME_DIR", runtime)
            .env("OMO_COMPUTER_FAKE_STOP_PATH", "live")
            .env("OMO_COMPUTER_FAKE_SCENARIO", scenario)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the engine spawns");
        drop(spawning);
        let sink = runtime.join(format!("fake-sink-{}.log", child.id()));
        let input = child.stdin.take().expect("stdin");
        let output = BufReader::new(child.stdout.take().expect("stdout"));
        Self {
            child,
            input: Some(input),
            output,
            sink,
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        let request = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        let input = self.input.as_mut().expect("stdin open");
        writeln!(input, "{request}").expect("a request line");
        input.flush().expect("flushed request");
        let mut line = String::new();
        self.output.read_line(&mut line).expect("a reply line");
        serde_json::from_str(&line).unwrap_or_else(|error| panic!("{error}: {line}"))
    }

    fn sink(&self) -> String {
        fs::read_to_string(&self.sink).unwrap_or_default()
    }

    fn finish(mut self) {
        self.input.take();
        let status = self.child.wait().expect("the engine exits");
        assert!(status.success(), "engine exit: {status}");
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.input.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn allowed_scenario(dir: &Path) -> PathBuf {
    let scenario = json!({
        "windows": [{
            "id": "101", "title": "t", "app": "Notes", "pid": 4242,
            "x": 0, "y": 0, "width": 800, "height": 600, "focused": true, "elevated": null
        }]
    });
    let path = dir.join("allowed.json");
    fs::write(&path, serde_json::to_vec(&scenario).expect("scenario JSON")).expect("scenario file");
    path
}

fn refusing_scope_scenario(dir: &Path) -> PathBuf {
    let scenario = json!({
        "windows": [{
            "id": "101", "title": "t", "app": "Notes", "pid": 4242,
            "x": 0, "y": 0, "width": 800, "height": 600, "focused": true, "elevated": null
        }],
        "consent": { "scope": ["NoSuchApp"] }
    });
    let path = dir.join("refusing-scope.json");
    fs::write(&path, serde_json::to_vec(&scenario).expect("scenario JSON")).expect("scenario file");
    path
}

fn assert_closed(engine: &mut Engine, label: &str) {
    let click = engine.call("click", json!({"target": "101", "x": 10, "y": 10}));
    assert_eq!(
        click["error"]["data"]["code"],
        json!("Closed"),
        "{label} click: {click}"
    );
    let capture = engine.call("capture", json!({"target": "101"}));
    assert_eq!(
        capture["error"]["data"]["code"],
        json!("Closed"),
        "{label} capture: {capture}"
    );
    assert!(
        !capture["error"]["data"]
            .as_object()
            .is_some_and(|data| data.contains_key("frameId")),
        "{label} returned a frame: {capture}"
    );
}

fn open_and_act(engine: &mut Engine) {
    let opened = engine.call("session.open", json!({"reportMode": "null"}));
    assert!(opened.get("result").is_some(), "open: {opened}");
    let started = engine.call("stopPath.start", json!({}));
    assert!(started.get("result").is_some(), "stopPath.start: {started}");
    let captured = engine.call("capture", json!({"target": "101"}));
    assert!(
        captured["result"]["data"].is_string(),
        "capture: {captured}"
    );
    assert!(
        captured["result"]["frameId"].is_string(),
        "capture frame: {captured}"
    );
    let clicked = engine.call("click", json!({"target": "101", "x": 10, "y": 10}));
    assert!(clicked.get("error").is_none(), "click: {clicked}");
    assert!(
        engine.sink().contains("post_input"),
        "input reached the backend: {}",
        engine.sink()
    );
}

#[test]
fn a_refused_open_stays_closed_and_the_next_open_allows_clicks_and_captures() {
    let root = tempfile::tempdir().expect("runtime");
    fs::write(root.path().join("leases"), b"blocked").expect("lease blocker");
    let scenario = allowed_scenario(root.path());
    let mut engine = Engine::start(root.path(), &scenario);

    let refused = engine.call("session.open", json!({"reportMode": "null"}));
    assert_eq!(
        refused["error"]["data"]["code"],
        json!("TransactionFailed"),
        "{refused}"
    );
    assert_closed(&mut engine, "after the refused open");
    assert!(
        engine.sink().is_empty(),
        "no input was sent: {}",
        engine.sink()
    );

    fs::remove_file(root.path().join("leases")).expect("lease blocker removed");
    open_and_act(&mut engine);
    engine.finish();
}

// Windows does not keep new files out of a read-only folder, so nothing would refuse the open there.
#[cfg(unix)]
#[test]
fn a_refused_reopen_closes_a_session_that_was_running() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().expect("runtime");
    let scenario = allowed_scenario(root.path());
    let mut engine = Engine::start(root.path(), &scenario);
    open_and_act(&mut engine);
    let sink_before = engine.sink();

    let sessions = root.path().join("leases").join("sessions");
    let original = fs::metadata(&sessions).expect("sessions dir").permissions();
    let mut readonly = original.clone();
    readonly.set_mode(0o500);
    fs::set_permissions(&sessions, readonly).expect("sessions dir is read-only");

    let refused = engine.call("session.open", json!({"reportMode": "null"}));
    assert_eq!(
        refused["error"]["data"]["code"],
        json!("TransactionFailed"),
        "{refused}"
    );
    assert_closed(&mut engine, "after the refused reopen");
    assert_eq!(engine.sink(), sink_before, "nothing more was sent");

    fs::set_permissions(&sessions, original).expect("sessions dir is writable");
    open_and_act(&mut engine);
    engine.finish();
}

#[test]
fn a_refused_open_does_not_affect_a_second_session() {
    let root = tempfile::tempdir().expect("runtime");
    let refusing = refusing_scope_scenario(root.path());
    let mut first = Engine::start(root.path(), &refusing);
    let refused = first.call("session.open", json!({"reportMode": "null"}));
    assert_eq!(
        refused["error"]["data"]["code"],
        json!("InvalidTarget"),
        "{refused}"
    );
    assert_eq!(
        refused["error"]["data"]["reason"],
        json!("app_unknown"),
        "{refused}"
    );
    assert_closed(&mut first, "first session after its refused open");
    assert!(
        first.sink().is_empty(),
        "no input was sent: {}",
        first.sink()
    );

    let scenario = allowed_scenario(root.path());
    let mut second = Engine::start(root.path(), &scenario);
    open_and_act(&mut second);

    assert_closed(&mut first, "first session after the second one opened");
    assert!(
        first.sink().is_empty(),
        "no input was sent: {}",
        first.sink()
    );
    second.finish();
    first.finish();
}

#[test]
fn a_restart_after_a_refused_open_opens_cleanly() {
    let root = tempfile::tempdir().expect("runtime");
    fs::write(root.path().join("leases"), b"blocked").expect("lease blocker");
    let scenario = allowed_scenario(root.path());

    let mut first = Engine::start(root.path(), &scenario);
    let refused = first.call("session.open", json!({"reportMode": "null"}));
    assert_eq!(
        refused["error"]["data"]["code"],
        json!("TransactionFailed"),
        "{refused}"
    );
    assert_closed(&mut first, "before restart");
    first.finish();

    let mut still_blocked = Engine::start(root.path(), &scenario);
    let refused_again = still_blocked.call("session.open", json!({"reportMode": "null"}));
    assert_eq!(
        refused_again["error"]["data"]["code"],
        json!("TransactionFailed"),
        "{refused_again}"
    );
    assert_closed(&mut still_blocked, "after restart while blocked");
    still_blocked.finish();

    fs::remove_file(root.path().join("leases")).expect("lease blocker removed");
    let mut restarted = Engine::start(root.path(), &scenario);
    open_and_act(&mut restarted);
    restarted.finish();
}
