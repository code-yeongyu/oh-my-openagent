//! Observe cleanup through the fake desktop without waking the engine with another request.
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};
use std::{fs, thread};

struct Visit {
    _root: tempfile::TempDir,
    engine: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    path: PathBuf,
    slot: PathBuf,
}

fn rpc(input: &mut ChildStdin, output: &mut BufReader<ChildStdout>, method: &str, params: Value) {
    let request = json!({"jsonrpc":"2.0", "id":1, "method":method, "params":params});
    writeln!(input, "{request}").expect("request");
    let mut line = String::new();
    output.read_line(&mut line).expect("reply");
    let reply: Value = serde_json::from_str(&line).expect("JSON");
    assert!(reply.get("result").is_some(), "{method}: {reply}");
}

fn start_visit() -> Visit {
    let root = tempfile::tempdir().expect("runtime");
    let mut engine = Command::new(env!("CARGO_BIN_EXE_omo-computer-engine"))
        .arg("--stdio")
        .env_clear()
        .env("HOME", root.path())
        .env("OMO_COMPUTER_RUNTIME_DIR", root.path())
        .env("OMO_COMPUTER_BACKEND", "fake")
        .env("OMO_COMPUTER_FAKE_STOP_PATH", "live")
        .env(
            "OMO_COMPUTER_FAKE_SCENARIO",
            omo_computer_backend_fake::fixtures_dir().join("v3-space-visit-restored.json"),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("engine");
    let path = root.path().join(format!("fake-sink-{}.log", engine.id()));
    let slot = root
        .path()
        .join(omo_computer_session::lease::LEASE_DIR)
        .join("control-slot.json");

    let mut input = engine.stdin.take().expect("stdin");
    let mut output = BufReader::new(engine.stdout.take().expect("stdout"));
    let mut call = |method: &str, params: Value| rpc(&mut input, &mut output, method, params);
    call("session.open", json!({"reportMode":"object"}));
    call("stopPath.start", json!({}));
    call(
        "control.grant",
        json!({"reason":"visit", "confirmationId":"test"}),
    );
    visit(&mut call);
    Visit {
        _root: root,
        engine,
        input,
        output,
        path,
        slot,
    }
}

fn visit(call: &mut impl FnMut(&str, Value)) {
    call("capture", json!({"target":"2"}));
    call(
        "click",
        json!({"target":"2", "delivery":"foreground", "x":5, "y":5}),
    );
}

#[test]
fn foreground_report_extends_the_lease_then_silence_restores_once() {
    let Visit {
        _root,
        mut engine,
        mut input,
        mut output,
        path,
        slot,
    } = start_visit();
    let sink = || fs::read_to_string(&path).expect("desktop events");
    let mut call = |method: &str, params: Value| rpc(&mut input, &mut output, method, params);
    let first = Instant::now();
    thread::sleep(Duration::from_secs(3));
    visit(&mut call);
    let renewed = Instant::now();
    thread::sleep(Duration::from_secs(11).saturating_sub(first.elapsed()));
    assert!(slot.is_file(), "second report must extend ownership");
    let extended = sink();
    assert_eq!(extended.matches("presence show").count(), 1);
    assert!(!extended.contains("presence hide") && !extended.contains("restore_space"));
    while slot.exists() && renewed.elapsed() < Duration::from_secs(12) {
        thread::sleep(Duration::from_millis(25));
    }
    assert!(
        !slot.try_exists().expect("slot status"),
        "idle slot still held"
    );
    let idle = sink();
    assert_eq!(
        idle.matches("restore_space display=1 space=A").count(),
        1,
        "{idle}"
    );
    assert_eq!(idle.matches("presence hide").count(), 1);
    call("stopPath.heartbeat", json!({}));
    call("control.release", json!({}));
    drop(input);
    assert!(engine.wait().expect("EOF").success());
    assert_eq!(sink(), idle);
}

#[test]
fn blocked_reply_defers_release_but_not_idle_expiry() {
    blocked_reply(true);
}

#[test]
fn eof_releases_while_the_final_reply_is_blocked() {
    blocked_reply(false);
}

fn blocked_reply(queue_release: bool) {
    let Visit {
        _root,
        mut engine,
        mut input,
        mut output,
        path,
        slot,
    } = start_visit();
    // Echo an id larger than the pipe, then leave stdout unread until cleanup.
    let id = "x".repeat(512 * 1024);
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","id":id,"method":"capabilities"})
    )
    .unwrap();
    if queue_release {
        writeln!(
            input,
            "{}",
            json!({"jsonrpc":"2.0","id":2,"method":"control.release"})
        )
        .unwrap();
    }
    drop(input);
    let start = Instant::now();
    let limit = Duration::from_secs(if queue_release { 12 } else { 2 });
    while slot.exists() && start.elapsed() < limit {
        thread::sleep(Duration::from_millis(25));
    }
    let elapsed = start.elapsed();
    let held = slot.try_exists().unwrap();
    let before = fs::read_to_string(&path).unwrap();
    let mut replies = String::new();
    std::io::Read::read_to_string(&mut output, &mut replies).unwrap();
    assert!(engine.wait().unwrap().success());
    assert!(!held, "lease still held before draining after {elapsed:?}");
    if queue_release {
        assert!(
            elapsed >= Duration::from_secs(9),
            "release ran ahead of flush: {elapsed:?}"
        );
    }
    assert_eq!(before.matches("restore_space display=1 space=A").count(), 1);
    assert_eq!(before.matches("presence hide").count(), 1);
    assert_eq!(fs::read_to_string(path).unwrap(), before);
    let mut lines = replies
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap());
    let first = lines.next().unwrap();
    assert!(first["id"] == id && first.get("result").is_some());
    if queue_release {
        let second = lines.next().unwrap();
        assert!(second["id"] == 2 && second.get("result").is_some());
    }
    assert!(lines.next().is_none());
}
