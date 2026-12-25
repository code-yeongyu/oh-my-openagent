//! Observe cleanup through the fake desktop without waking the engine with another request.
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};
use std::{fs, thread};

/// One spawn at a time. macOS has no `pipe2`, so `std` marks a new pipe close-on-exec in a second step,
/// and an engine spawned in between inherits the write end of its sibling's stdin. The sibling then
/// never sees its EOF, and holds the lease until the idle deadline.
static SPAWN: Mutex<()> = Mutex::new(());

struct Visit {
    _root: tempfile::TempDir,
    engine: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    path: PathBuf,
    slot: PathBuf,
    /// When the first visit's reply arrived: the lease was renewed just before it.
    first_report: Instant,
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
    let spawning = SPAWN.lock().unwrap_or_else(PoisonError::into_inner);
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
    drop(spawning);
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
    let first_report = Instant::now();
    Visit {
        _root: root,
        engine,
        input,
        output,
        path,
        slot,
        first_report,
    }
}

fn visit(call: &mut impl FnMut(&str, Value)) {
    call("capture", json!({"target":"2"}));
    call(
        "click",
        json!({"target":"2", "delivery":"foreground", "x":5, "y":5}),
    );
}

fn wait_until(deadline: Instant) {
    if let Some(left) = deadline.checked_duration_since(Instant::now()) {
        thread::sleep(left);
    }
}

fn slot_released(slot: &Path, deadline: Instant) -> bool {
    loop {
        if !slot.try_exists().expect("slot status") {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(25));
    }
}

// The stdio engine expires the lease on the real 10 s wall-clock deadline; there is no test
// override by design (the nine OMO_COMPUTER_* seams carry no timing), so these waits are real
// and only their widths grow: the second visit lands mid-window and every deadline has room.
#[test]
fn foreground_report_extends_the_lease_then_silence_restores_once() {
    let Visit {
        _root,
        mut engine,
        mut input,
        mut output,
        path,
        slot,
        first_report,
    } = start_visit();
    let sink = || fs::read_to_string(&path).expect("desktop events");
    let mut call = |method: &str, params: Value| rpc(&mut input, &mut output, method, params);
    wait_until(first_report + Duration::from_secs(4));
    visit(&mut call);
    let renewed = Instant::now();
    // Past the first report's deadline: only the second report can still hold the slot.
    wait_until(first_report + Duration::from_millis(10_500));
    assert!(slot.is_file(), "second report must extend ownership");
    let extended = sink();
    assert_eq!(extended.matches("presence show").count(), 1);
    assert!(!extended.contains("presence hide") && !extended.contains("restore_space"));
    assert!(
        slot_released(&slot, renewed + Duration::from_secs(15)),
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
        first_report,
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
    let released = if queue_release {
        // The queued release cannot surface while the reply is blocked, so only the idle
        // deadline can release; allow a wide margin after the 10 s mark.
        slot_released(&slot, first_report + Duration::from_secs(16))
    } else {
        // EOF closes the session without visiting the 10 s idle deadline; allow 8 s
        // headroom on loaded 3-vCPU CI runners while still proving release beat the deadline.
        slot_released(&slot, Instant::now() + Duration::from_secs(8))
    };
    let elapsed = first_report.elapsed();
    let held = slot.try_exists().unwrap();
    let before = fs::read_to_string(&path).unwrap();
    let mut replies = String::new();
    std::io::Read::read_to_string(&mut output, &mut replies).unwrap();
    assert!(engine.wait().unwrap().success());
    assert!(!held, "lease still held before draining after {elapsed:?}");
    assert!(released);
    if queue_release {
        assert!(
            elapsed >= Duration::from_secs(9),
            "release ran ahead of flush: {elapsed:?}"
        );
    } else {
        assert!(
            elapsed < Duration::from_secs(9),
            "EOF release waited for idle expiry: {elapsed:?}"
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
