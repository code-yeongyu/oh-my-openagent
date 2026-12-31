//! `$/cancel` against the running engine process: the reader takes it while a call runs, the call
//! ends between two units, and the desktop comes back once.

use std::io::Write;
use std::process::{Child, ExitStatus, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use std::{fs, thread};

use serde_json::{json, Value};
use support::{fixture, Engine};

mod support;

/// Far above what a reply takes on a loaded machine, and far below the fake's own stall limit.
const REPLY_WITHIN: Duration = Duration::from_secs(20);

fn stalling(after: u32) -> Engine {
    let mut desktop = fixture("v3-space-visit-restored.json");
    desktop["input_stall"] = json!({ "after": after });
    desktop["ax"] = json!({ "1": { "role": "window", "title": "t" } });
    Engine::granted(&desktop)
}

/// Sends the request, and comes back once the desktop says `until`.
fn start(engine: &mut Engine, method: &str, params: Value, until: &str) {
    engine.send(&json!({"jsonrpc":"2.0", "id":7, "method":method, "params":params}));
    let sink = engine.sink.clone();
    let (seen, stalled) = mpsc::channel();
    let line = until.to_owned();
    thread::spawn(move || loop {
        let desktop = fs::read_to_string(&sink).unwrap_or_default();
        if desktop.lines().any(|seen| seen == line) {
            return seen.send(());
        }
        thread::yield_now();
    });
    stalled.recv_timeout(REPLY_WITHIN).expect("the call runs");
}

/// Sends the request, cancels it once the desktop says `until`, and answers with its reply. No line
/// but the cancel goes in between.
fn cancelled(engine: &mut Engine, method: &str, params: Value, until: &str) -> Value {
    start(engine, method, params, until);
    // An ID that is not running cancels nothing.
    engine.send(&json!({"jsonrpc":"2.0", "method":"$/cancel", "params":{"id":6}}));
    engine.send(&json!({"jsonrpc":"2.0", "method":"$/cancel", "params":{"id":7}}));
    let asked = Instant::now();
    let reply = engine.reply();
    assert!(asked.elapsed() < REPLY_WITHIN, "the wait did not hear it");
    assert_eq!(reply["id"], 7);
    reply
}

fn exited(mut child: Child) -> ExitStatus {
    let (exited, exit) = mpsc::channel();
    thread::spawn(move || exited.send(child.wait()));
    let status = exit.recv_timeout(REPLY_WITHIN).expect("the engine exits");
    status.expect("exit")
}

fn assert_given_back_once(engine: &Engine) {
    let desktop = engine.desktop();
    let restored = desktop.matches("restore_space display=1 space=A").count();
    assert_eq!(restored, 1, "{desktop}");
    assert_eq!(desktop.matches("presence hide").count(), 1, "{desktop}");
    assert!(!engine.slot.exists(), "the slot is free");
}

/// The desktop is not touched again by whatever ends the work after the cancel.
fn assert_quiet_to_the_end(mut engine: Engine) {
    let before = engine.desktop();
    engine.call("control.revoke", json!({}));
    engine.input.flush().expect("flushed");
    let Engine {
        mut child,
        input,
        sink,
        _root,
        ..
    } = engine;
    drop(input);
    assert!(child.wait().expect("exit").success(), "no kill, no failure");
    assert_eq!(fs::read_to_string(sink).expect("desktop"), before);
}

#[test]
fn a_cancel_in_the_middle_of_a_text_gives_the_desktop_back_once_and_says_what_was_typed() {
    let mut engine = stalling(4);
    engine.call("capture", json!({"target":"2"}));
    // The click is three events, so the stall is the text's.
    engine.visit();
    let text = json!({"target":"desktop", "text":"abcdefgh"});
    let reply = cancelled(&mut engine, "typeText", text, "input stalled");
    let data = &reply["error"]["data"];
    assert_eq!(data["code"], "Cancelled", "{reply}");
    assert_eq!(data["delivered"], json!({"count":4, "of":8}));
    let sent = json!({"delivery":"delivered_unverified", "retry":"unsafe"});
    assert_eq!(data["disposition"], sent);
    assert_eq!(data["focusRestoration"], "restored");
    assert_eq!(data["spaceRestoration"], "restored");
    assert_given_back_once(&engine);
    assert!(engine.desktop().contains("text \"abcd\""));
    engine.call("windows", json!({}));
    assert_quiet_to_the_end(engine);
}

#[test]
fn a_cancel_with_a_key_down_leaves_none_down() {
    // Three events of the visit, then the pointer and the modifier.
    let mut engine = stalling(5);
    engine.visit();
    let click = json!({
        "target":"2", "delivery":"foreground", "x":5, "y":5, "modifiers":["shift"]
    });
    let reply = cancelled(&mut engine, "click", click, "input stalled");
    let data = &reply["error"]["data"];
    assert_eq!(data["code"], "Cancelled", "{reply}");
    assert_eq!(data["delivered"], json!({"count":2, "of":5}));
    assert!(data.get("inputStillDown").is_none());
    let desktop = engine.desktop();
    let lines: Vec<&str> = desktop.lines().collect();
    let at = |wanted: &str| lines.iter().position(|line| line.ends_with(wanted));
    let up = at("key \"shift\" down=false").expect("the key went up");
    assert!(at("key \"shift\" down=true").expect("the key went down") < up);
    assert!(up < at("presence hide").expect("the lease ended"));
    assert_given_back_once(&engine);
    assert_quiet_to_the_end(engine);
}

#[test]
fn a_cancel_while_the_lease_is_being_taken_sends_nothing() {
    let mut desktop = fixture("v3-space-visit-restored.json");
    desktop["foreground"]["enter_stalls"] = json!(true);
    let mut engine = Engine::granted(&desktop);
    engine.call("capture", json!({"target":"2"}));
    let click = json!({"target":"2", "delivery":"foreground", "x":5, "y":5});
    let reply = cancelled(&mut engine, "click", click, "enter stalled");
    let data = &reply["error"]["data"];
    assert_eq!(data["code"], "Cancelled", "{reply}");
    let unsent = json!({"delivery":"not_delivered", "retry":"safe"});
    assert_eq!(data["disposition"], unsent);
    assert!(!engine.desktop().contains("post_input"));
    assert_given_back_once(&engine);
    assert_quiet_to_the_end(engine);
}

/// Nobody is left to cancel the call, and nobody waits for the request behind it.
#[test]
fn a_host_that_is_gone_ends_the_text_and_the_engine_gives_the_desktop_back_and_exits() {
    for reads_on in [true, false] {
        let mut engine = stalling(4);
        engine.visit();
        let text = json!({"target":"desktop", "text":"abcdefgh"});
        start(&mut engine, "typeText", text, "input stalled");
        let next = json!({"target":"desktop", "text":"xyz"});
        engine.send(&json!({"jsonrpc":"2.0", "id":8, "method":"typeText", "params":next}));
        let Engine {
            child,
            input,
            output,
            sink,
            slot,
            _root,
        } = engine;
        let _output = reads_on.then_some(output);
        drop(input);
        exited(child);
        let desktop = fs::read_to_string(sink).expect("desktop");
        assert!(desktop.contains("text \"abcd\""), "{desktop}");
        assert!(!desktop.contains("xyz"), "{desktop}");
        let restored = desktop.matches("restore_space display=1 space=A").count();
        assert_eq!(restored, 1, "{desktop}");
        assert_eq!(desktop.matches("presence hide").count(), 1, "{desktop}");
        assert!(!slot.exists(), "the slot is free");
    }
}

/// A host that died took every pipe with it. The return logs that its observation cannot be written.
#[test]
fn a_warning_nobody_can_read_does_not_cut_the_return_short() {
    let mut desktop = fixture("v3-space-visit-restored.json");
    desktop["input_stall"] = json!({ "after": 4 });
    let mut engine = Engine::granted_with(&desktop, Stdio::piped());
    engine.visit();
    let telemetry = engine._root.path().join("telemetry.jsonl");
    fs::remove_file(&telemetry).expect("written so far");
    fs::create_dir(telemetry).expect("no file can be written there");
    let text = json!({"target":"desktop", "text":"abcdefgh"});
    start(&mut engine, "typeText", text, "input stalled");
    let Engine {
        mut child,
        input,
        output,
        sink,
        slot,
        _root,
    } = engine;
    drop((child.stderr.take().expect("stderr"), output, input));
    let status = exited(child);
    let desktop = fs::read_to_string(sink).expect("desktop");
    let restored = desktop.matches("restore_space display=1 space=A").count();
    assert_eq!(restored, 1, "{desktop}");
    assert_eq!(desktop.matches("presence hide").count(), 1, "{desktop}");
    assert!(!slot.exists(), "the slot is free");
    assert_eq!(status.code(), Some(1), "no reply could be written");
}

/// The locks of a process go with it, so another engine can take the desktop.
#[test]
fn an_engine_that_hangs_without_a_host_ends_itself() {
    let mut desktop = fixture("v3-space-visit-restored.json");
    desktop["input_stall"] = json!({ "after": 4, "hangs": true });
    let mut engine = Engine::granted(&desktop);
    engine.visit();
    let text = json!({"target":"desktop", "text":"abcdefgh"});
    start(&mut engine, "typeText", text, "input stalled");
    let Engine {
        child,
        input,
        output: _output,
        _root,
        ..
    } = engine;
    drop(input);
    assert_eq!(exited(child).code(), Some(1));
}

/// Background work is cancelled the same way, with no desktop to give back.
#[test]
fn a_cancelled_background_text_stops_and_the_next_call_runs_whole() {
    let mut engine = stalling(3);
    let text = json!({"target":"1", "text":"abcdefgh"});
    let reply = cancelled(&mut engine, "typeText", text, "input stalled");
    let data = &reply["error"]["data"];
    assert_eq!(data["delivered"], json!({"count":3, "of":8}), "{reply}");
    assert!(!engine.desktop().contains("presence"));
    engine.call("observe", json!({"target":"1"}));
    engine.call("typeText", json!({"target":"1", "text":"ab"}));
    assert!(engine.desktop().contains("text \"ab\""));
    assert_quiet_to_the_end(engine);
}

/// Said by whoever hears it first: the cancelled call, the end of the work or the engine's exit.
#[test]
fn a_desktop_that_does_not_come_back_is_said_once() {
    let mut desktop = fixture("v3-space-visit-restored.json");
    desktop["foreground"]["restore_fails"] = json!(true);
    let started = || {
        let mut engine = Engine::granted(&desktop);
        engine.visit();
        engine
    };
    let revoke = json!({"jsonrpc":"2.0", "id":3, "method":"control.revoke"});
    let mut asked = started();
    asked.send(&revoke);
    let reply = asked.reply();
    assert_eq!(
        reply["error"]["data"]["code"], "FocusRestoreFailed",
        "{reply}"
    );
    asked.call("control.revoke", json!({}));
    for (engine, is_clean) in [(asked, true), (started(), false)] {
        let Engine {
            mut child,
            input,
            _root,
            ..
        } = engine;
        drop(input);
        assert_eq!(child.wait().expect("exit").success(), is_clean);
    }
}
