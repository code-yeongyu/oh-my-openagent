//! `engine.hello` through the real engine process: the first frame a host sends, and the one
//! that tells it the byte ceilings and the ABI to check before it opens a session.

use std::io::Write;
use std::process::{Command, Stdio};

use omo_computer_core::hello::{Hello, Limits, ABI, PROTOCOL_VERSION};
use serde_json::{json, Value};

fn replies(root: &tempfile::TempDir, requests: &[Value]) -> Vec<Value> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_omo-computer-engine"))
        .arg("--stdio")
        .env_clear()
        .envs(std::env::vars().filter(|(name, _)| !name.starts_with("OMO_COMPUTER_")))
        .env("OMO_COMPUTER_BACKEND", "fake")
        .env("OMO_COMPUTER_RUNTIME_DIR", root.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("the engine spawns");
    let mut stdin = child.stdin.take().expect("stdin");
    for request in requests {
        writeln!(stdin, "{request}").expect("a request line");
    }
    drop(stdin);
    let output = child.wait_with_output().expect("the engine exits");
    assert!(output.status.success(), "engine exit: {}", output.status);
    String::from_utf8(output.stdout)
        .expect("UTF-8 replies")
        .lines()
        .map(|line| serde_json::from_str(line).expect("a reply is JSON"))
        .collect()
}

fn hello(id: &Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "engine.hello", "params": {} })
}

#[test]
fn hello_reports_the_abi_and_the_limits_before_a_session_opens() {
    let root = tempfile::tempdir().expect("runtime root");
    let answered = replies(&root, &[hello(&json!(1)), hello(&json!("two"))]);
    assert_eq!(answered.len(), 2, "{answered:?}");
    assert_eq!(
        [&answered[0]["id"], &answered[1]["id"]],
        [&json!(1), &json!("two")]
    );
    let first: Hello = serde_json::from_value(answered[0]["result"].clone())
        .unwrap_or_else(|error| panic!("{error}: {}", answered[0]));
    assert_eq!(first.protocol_version, PROTOCOL_VERSION);
    assert_eq!(first.abi, ABI);
    assert_eq!(first.limits, Limits::local());
}

#[test]
fn hello_names_one_machine_per_lock_directory() {
    let machine = |root: &tempfile::TempDir| {
        replies(root, &[hello(&json!(1))])[0]["result"]["machineId"]
            .as_str()
            .expect("a machine id")
            .to_owned()
    };
    let (one, other) = (
        tempfile::tempdir().expect("runtime root"),
        tempfile::tempdir().expect("runtime root"),
    );
    assert_eq!(machine(&one), machine(&one), "stable across restarts");
    assert_ne!(machine(&one), machine(&other), "another lock is another id");
}

#[test]
fn hello_refuses_unknown_params() {
    let root = tempfile::tempdir().expect("runtime root");
    let request =
        json!({ "jsonrpc": "2.0", "id": 1, "method": "engine.hello", "params": { "code": "1" } });
    assert_eq!(
        replies(&root, &[request])[0]["error"]["code"],
        json!(-32_602)
    );
}
