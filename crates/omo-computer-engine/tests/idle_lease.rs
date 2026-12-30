//! Observe cleanup through the fake desktop without waking the engine with another request.
use std::io::{BufRead, Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};
use std::{fs, thread};

use serde_json::{json, Value};
use support::{fixture, Engine};

mod support;

fn started() -> (Engine, Instant) {
    let mut engine = Engine::granted(&fixture("v3-space-visit-restored.json"));
    engine.visit();
    // The lease was renewed just before this reply arrived.
    (engine, Instant::now())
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
    let (mut engine, first_report) = started();
    let slot = engine.slot.clone();
    wait_until(first_report + Duration::from_secs(4));
    engine.visit();
    let renewed = Instant::now();
    // Past the first report's deadline: only the second report can still hold the slot.
    wait_until(first_report + Duration::from_millis(10_500));
    assert!(slot.is_file(), "second report must extend ownership");
    let extended = engine.desktop();
    assert_eq!(extended.matches("presence show").count(), 1);
    assert!(!extended.contains("presence hide") && !extended.contains("restore_space"));
    assert!(
        slot_released(&slot, renewed + Duration::from_secs(15)),
        "idle slot still held"
    );
    let idle = engine.desktop();
    assert_eq!(
        idle.matches("restore_space display=1 space=A").count(),
        1,
        "{idle}"
    );
    assert_eq!(idle.matches("presence hide").count(), 1);
    engine.call("stopPath.heartbeat", json!({}));
    engine.call("control.release", json!({}));
    let Engine {
        mut child,
        input,
        sink,
        _root,
        ..
    } = engine;
    drop(input);
    assert!(child.wait().expect("EOF").success());
    assert_eq!(fs::read_to_string(sink).expect("desktop events"), idle);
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
    let (engine, first_report) = started();
    let Engine {
        mut child,
        mut input,
        mut output,
        sink: path,
        slot,
        _root,
    } = engine;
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
    output.fill_buf().expect("the reply is under way");
    // The end of the input is a second way out of the lease, so the first case keeps it open.
    let held_open = queue_release.then_some(input);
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
    output.read_line(&mut replies).unwrap();
    if queue_release {
        output.read_line(&mut replies).unwrap();
    }
    drop(held_open);
    output.read_to_string(&mut replies).unwrap();
    assert!(child.wait().unwrap().success());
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
