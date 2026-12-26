use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

use omo_computer_core::results::Diagnosis;
use serde_json::Value;

fn requests(backend: &str, lines: &str) -> Vec<Value> {
    let home = tempfile::tempdir().expect("isolated home");
    let mut child = Command::new(env!("CARGO_BIN_EXE_omo-computer-engine"))
        .arg("--stdio")
        .env_clear()
        .env("HOME", home.path())
        .env("USERPROFILE", home.path())
        .env("LOCALAPPDATA", home.path())
        .env("APPDATA", home.path())
        .env("OMO_COMPUTER_BACKEND", backend)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start engine");
    let mut input = child.stdin.take().expect("stdin");
    let mut output = BufReader::new(child.stdout.take().expect("stdout")).lines();
    let replies = lines
        .lines()
        .map(|line| {
            writeln!(input, "{line}").expect("request");
            let reply = output.next().expect("answered").expect("reply");
            serde_json::from_str(&reply).expect("RPC reply")
        })
        .collect();
    drop(input);
    assert!(child.wait().expect("engine exits").success());
    replies
}

#[test]
fn a_macos_launch_answers_diagnosis_everywhere_and_opens_a_session_only_on_a_mac() {
    let replies = requests(
        "macos",
        r#"{"jsonrpc":"2.0","id":1,"method":"diagnose"}
{"jsonrpc":"2.0","id":2,"method":"diagnose","params":{"grant":true}}
{"jsonrpc":"2.0","id":3,"method":"session.open"}
{"jsonrpc":"2.0","id":4,"method":"capture"}
{"jsonrpc":"2.0","id":5,"method":"diagnose","params":{}}
"#,
    );
    assert_eq!(replies.len(), 5);
    for i in [0, 4] {
        assert_eq!(replies[i]["id"], i + 1);
        let diagnosis: Diagnosis =
            serde_json::from_value(replies[i]["result"].clone()).expect("typed diagnosis");
        assert!(!diagnosis.ok);
        let capture = &diagnosis.permissions["capture"];
        #[cfg(not(target_os = "macos"))]
        {
            assert_eq!(
                capture.state,
                omo_computer_core::results::PermissionState::Unknown
            );
            assert_eq!(capture.relaunch_required, None);
        }
        #[cfg(target_os = "macos")]
        assert!(capture.relaunch_required.is_some());
    }
    assert_eq!(replies[1]["error"]["code"], -32602);
    // Without a Mac behind it the launch knows no other method.
    let is_mac = cfg!(target_os = "macos");
    assert_eq!(replies[2]["result"].is_object(), is_mac, "{}", replies[2]);
    for reply in &replies[2..4] {
        assert_eq!(reply["error"]["code"] != -32601, is_mac, "{reply}");
    }
}

#[test]
fn fake_does_not_dispatch_host_diagnosis() {
    let replies = requests("fake", r#"{"jsonrpc":"2.0","id":1,"method":"diagnose"}"#);
    assert_eq!(replies[0]["error"]["code"], -32601);
}
