//! Observe cleanup through the fake desktop without waking the engine with another request.
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use std::{fs, thread};

#[test]
fn foreground_report_extends_the_lease_then_silence_restores_once() {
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
    let sink = || fs::read_to_string(&path).expect("desktop events");
    let mut input = engine.stdin.take().expect("stdin");
    let mut output = BufReader::new(engine.stdout.take().expect("stdout"));
    let mut call = |method: &str, params: Value| {
        let request = json!({"jsonrpc":"2.0", "id":1, "method":method, "params":params});
        writeln!(input, "{request}").expect("request");
        let mut line = String::new();
        output.read_line(&mut line).expect("reply");
        let reply: Value = serde_json::from_str(&line).expect("JSON");
        assert!(reply.get("result").is_some(), "{method}: {reply}");
    };
    call("session.open", json!({"reportMode":"object"}));
    call("stopPath.start", json!({}));
    call(
        "control.grant",
        json!({"reason":"visit", "confirmationId":"test"}),
    );
    let mut visit = || {
        call("capture", json!({"target":"2"}));
        call(
            "click",
            json!({"target":"2", "delivery":"foreground", "x":5, "y":5}),
        );
    };
    visit();
    let first = Instant::now();
    thread::sleep(Duration::from_secs(3));
    visit();
    let renewed = Instant::now();
    thread::sleep(Duration::from_secs(11).saturating_sub(first.elapsed()));
    let slot = root
        .path()
        .join(omo_computer_session::lease::LEASE_DIR)
        .join("control-slot.json");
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
