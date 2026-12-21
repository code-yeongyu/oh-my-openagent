use std::io::Write;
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
        .stderr(Stdio::piped())
        .spawn()
        .expect("start engine");
    let sent = child
        .stdin
        .take()
        .expect("stdin")
        .write_all(lines.as_bytes());
    let output = child.wait_with_output().expect("engine exits");
    assert!(output.status.success(), "{output:?}");
    sent.expect("send requests");
    String::from_utf8(output.stdout)
        .expect("UTF-8")
        .lines()
        .map(|line| serde_json::from_str(line).expect("RPC reply"))
        .collect()
}

#[test]
fn macos_launch_serves_only_permission_diagnosis() {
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
    assert_eq!(replies[2]["error"]["code"], -32601);
    assert_eq!(replies[3]["error"]["code"], -32601);
}

#[test]
fn fake_does_not_dispatch_host_diagnosis() {
    let replies = requests("fake", r#"{"jsonrpc":"2.0","id":1,"method":"diagnose"}"#);
    assert_eq!(replies[0]["error"]["code"], -32601);
}
