//! The consent file the host hands the engine at launch, read by a real engine process.
#![cfg(unix)]

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{symlink, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const HANDED: &str = include_str!("../../omo-computer-session/fixtures/consent-files.json");
const DESKTOP: &str = r#"{"displays":[{"id":"1","name":"Display","x":0,"y":0,"width":640,"height":480,"scale":1.0,"pixelX":0,"pixelY":0,"pixelWidth":640,"pixelHeight":480,"isPrimary":true}],"windows":[{"id":"1","title":"t","app":"Notes","pid":4242,"x":0,"y":0,"width":100,"height":100,"focused":true,"elevated":null}],"ax":{"1":{"role":"window","title":"t"}}}"#;

fn handed() -> Value {
    serde_json::from_str(HANDED).expect("fixture")
}

fn file(name: &str) -> String {
    handed()["files"][name].as_str().expect(name).to_owned()
}

/// Replaces the file as the host does.
fn hand_over(path: &Path, text: &str) {
    let temp = path.with_extension("new");
    let mut new = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)
        .expect("temp");
    new.write_all(text.as_bytes()).expect("written");
    fs::rename(&temp, path).expect("in place");
}

struct Engine {
    root: tempfile::TempDir,
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.child.kill().expect("this test's own child");
        self.child.wait().expect("reaped");
    }
}

impl Engine {
    fn launch(prepare: impl FnOnce(&Path)) -> Self {
        Self::launch_with(handed()["key"].as_str(), prepare)
    }

    fn launch_with(key: Option<&str>, prepare: impl FnOnce(&Path)) -> Self {
        let root = tempfile::tempdir().expect("root");
        let path = root.path().join("consent.json");
        prepare(&path);
        let desktop = root.path().join("desktop.json");
        fs::write(&desktop, DESKTOP).expect("desktop");
        let mut child = Command::new(env!("CARGO_BIN_EXE_omo-computer-engine"))
            .arg("--stdio")
            .env_clear()
            .envs(key.map(|key| ("OMO_COMPUTER_CONSENT_KEY", key)))
            .env("HOME", root.path())
            .env("OMO_COMPUTER_RUNTIME_DIR", root.path())
            .env("OMO_COMPUTER_BACKEND", "fake")
            .env("OMO_COMPUTER_FAKE_STOP_PATH", "live")
            .env("OMO_COMPUTER_FAKE_SCENARIO", &desktop)
            .env("OMO_COMPUTER_CONSENT_FILE", &path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("engine");
        let input = child.stdin.take().expect("stdin");
        let output = BufReader::new(child.stdout.take().expect("stdout"));
        Self {
            root,
            child,
            input,
            output,
        }
    }

    fn consent(&self) -> PathBuf {
        self.root.path().join("consent.json")
    }

    fn call(&mut self, method: &str, params: &Value) -> Value {
        let request = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        writeln!(self.input, "{request}").expect("request");
        let mut line = String::new();
        self.output.read_line(&mut line).expect("reply");
        serde_json::from_str(&line).expect("JSON")
    }

    fn open(&mut self) {
        let opened = self.call("session.open", &json!({"reportMode": "object"}));
        assert!(opened["result"].is_object(), "{opened}");
        self.call("stopPath.start", &json!({}));
    }

    fn click(&mut self, delivery: &str) -> Value {
        self.call("capture", &json!({"target": "1"}));
        self.call("observe", &json!({"target": "1"}));
        let at = json!({"target": "1", "x": 5, "y": 5, "delivery": delivery});
        self.call("click", &at)
    }

    fn desktop(&self) -> String {
        let sink = format!("fake-sink-{}.log", self.child.id());
        fs::read_to_string(self.root.path().join(sink)).expect("desktop events")
    }

    fn fault(&mut self) -> Value {
        self.call("diagnose", &json!({}))["result"]["consentFault"].clone()
    }
}

#[test]
fn a_file_that_allows_input_admits_it_and_one_that_does_not_refuses() {
    for (name, allowed) in [("allowed", true), ("readOnly", false), ("off", false)] {
        let mut engine = Engine::launch(|path| hand_over(path, &file(name)));
        engine.open();
        let reply = engine.click("background");
        assert_eq!(reply["result"].is_object(), allowed, "{name}: {reply}");
        assert_eq!(engine.desktop().contains("down=true"), allowed, "{name}");
        assert_eq!(engine.fault(), Value::Null, "{name}");
    }
}

/// The rows a weaker reader would take for the key itself: it starts and ends in 00.
#[test]
fn a_perfect_file_without_a_readable_key_admits_nothing() {
    let handed = handed();
    let key = handed["key"].as_str().expect("key");
    let signed = format!("+{}", &key[1..]);
    let no_digit = format!("g{}", &key[1..]);
    for (what, key) in [
        ("no key", None),
        ("empty", Some("")),
        ("62 digits", Some(&key[..62])),
        ("63 digits", Some(&key[..63])),
        ("a sign", Some(signed.as_str())),
        ("no digit", Some(no_digit.as_str())),
    ] {
        let mut engine = Engine::launch_with(key, |path| hand_over(path, &file("allowed")));
        assert_eq!(engine.fault(), "tampered", "{what}");
        engine.open();
        let reply = engine.click("background");
        assert!(reply["error"].is_object(), "{what}: {reply}");
        assert!(!engine.desktop().contains("down="), "{what}");
    }
}

type Broken = fn(&Path);

#[test]
fn a_file_that_cannot_be_trusted_is_read_only_and_the_diagnosis_says_why() {
    let rows: [(&str, Broken); 11] = [
        ("missing", |_| {}),
        ("linked", |path| {
            let real = path.with_extension("real");
            hand_over(&real, &file("allowed"));
            symlink(real, path).expect("link");
        }),
        ("not_a_file", |path| {
            fs::create_dir(path).expect("directory")
        }),
        ("open_to_others", |path| {
            hand_over(path, &file("allowed"));
            fs::set_permissions(path, fs::Permissions::from_mode(0o640)).expect("mode");
        }),
        ("too_large", |path| {
            hand_over(path, &(file("allowed") + &" ".repeat(70_000)));
        }),
        ("malformed", |path| hand_over(path, "{}")),
        ("malformed", |path| hand_over(path, &file("memberMissing"))),
        ("malformed", |path| hand_over(path, &file("memberUnknown"))),
        ("malformed", |path| hand_over(path, &file("memberWrong"))),
        ("tampered", |path| {
            // The word stays in place, so only the seal can tell.
            let widened = file("readOnly").replace("policy", "granted");
            hand_over(path, &widened);
        }),
        ("unreadable", |path| {
            hand_over(path, &file("allowed"));
            fs::set_permissions(path, fs::Permissions::from_mode(0o000)).expect("mode");
        }),
    ];
    for (fault, prepare) in rows {
        let mut engine = Engine::launch(prepare);
        assert_eq!(engine.fault(), fault, "read at launch");
        engine.open();
        let reply = engine.click("background");
        assert!(reply["error"].is_object(), "{fault}: {reply}");
        assert!(!engine.desktop().contains("down="), "{fault}");
        assert_eq!(engine.fault(), fault);
    }
}

#[test]
fn an_older_file_put_back_is_tampered_until_the_host_writes_again() {
    let mut engine = Engine::launch(|path| hand_over(path, &file("allowed")));
    engine.open();
    hand_over(&engine.consent(), &file("readOnly"));
    assert!(engine.click("background")["error"].is_object());
    hand_over(&engine.consent(), &file("allowed"));
    assert!(engine.click("background")["error"].is_object());
    assert_eq!(engine.fault(), "tampered");
    assert!(!engine.desktop().contains("down="));
    hand_over(&engine.consent(), &file("allowedAgain"));
    let reply = engine.click("background");
    assert!(reply["result"].is_object(), "{reply}");
}

#[test]
fn a_withdrawal_ends_a_waiting_lease_and_a_wider_file_does_not_bring_it_back() {
    let mut engine = Engine::launch(|path| hand_over(path, &file("allowed")));
    engine.open();
    engine.call("control.grant", &json!({"reason": "test"}));
    let led = engine.click("foreground");
    assert!(led["result"].is_object(), "{led}");
    assert!(!engine.desktop().contains("presence hide"));
    hand_over(&engine.consent(), &file("readOnly"));
    // No request comes in. The idle end of a lease is ten seconds away.
    let give_up = Instant::now() + Duration::from_secs(5);
    while !engine.desktop().contains("presence hide") {
        assert!(Instant::now() < give_up, "the lease outlived the consent");
        std::thread::yield_now();
    }
    hand_over(&engine.consent(), &file("allowedAgain"));
    let again = engine.click("foreground");
    assert_eq!(again["error"]["data"]["code"], "ControlRequired", "{again}");
    assert_eq!(engine.desktop().matches("presence show").count(), 1);
}

/// The marker outlives the engine that wrote it. A later one opens no session under it, so it has given
/// out no token.
#[test]
fn a_stop_left_by_an_earlier_engine_can_be_taken_back_and_the_next_engine_opens() {
    let marker = |engine: &Engine| engine.root.path().join("global-stop");
    let mut engine = Engine::launch(|path| {
        hand_over(path, &file("allowed"));
        let marker = path.with_file_name("global-stop");
        hand_over(&marker, "omo-global-stop-v1\n");
    });
    let opened = engine.call("session.open", &json!({"reportMode": "object"}));
    assert_eq!(opened["error"]["data"]["code"], "Suspended", "{opened}");
    let wrong = engine.call("stopPath.resume", &json!({"token": "wrong"}));
    assert_eq!(wrong["error"]["data"]["code"], "PermissionDenied");
    assert!(marker(&engine).exists());
    let resumed = engine.call("stopPath.resume", &json!({"token": ""}));
    assert_eq!(resumed["result"]["suspended"], false, "{resumed}");
    assert!(!marker(&engine).exists());
    engine.open();
    let reply = engine.click("background");
    assert!(reply["result"].is_object(), "{reply}");
}

#[cfg(target_os = "linux")]
#[test]
fn a_real_backend_without_a_file_says_that_none_was_handed_over() {
    let home = tempfile::tempdir().expect("home");
    let mut child = Command::new(env!("CARGO_BIN_EXE_omo-computer-engine"))
        .arg("--stdio")
        .env_clear()
        .env("HOME", home.path())
        .env("XDG_RUNTIME_DIR", home.path())
        .env("XDG_STATE_HOME", home.path())
        .env("OMO_COMPUTER_BACKEND", "x11")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("engine");
    let request = br#"{"jsonrpc":"2.0","id":1,"method":"diagnose","params":{}}"#;
    let mut input = child.stdin.take().expect("stdin");
    input.write_all(request).expect("request");
    drop(input);
    let output = child.wait_with_output().expect("exits");
    let reply: Value = serde_json::from_slice(&output.stdout).expect("reply");
    assert_eq!(reply["result"]["consentFault"], "not_handed_over");
}

/// The replies of an engine whose user has no runtime directory, as in a container or an SSH session. The
/// host cannot write a file there, and it still has to be able to start the engine and to ask it why.
#[cfg(target_os = "linux")]
fn without_a_runtime_directory(home: &Path) -> Vec<Value> {
    let consent = home.join("consent.json");
    hand_over(&consent, &file("allowed"));
    let mut child = Command::new(env!("CARGO_BIN_EXE_omo-computer-engine"))
        .arg("--stdio")
        .env_clear()
        .env("HOME", home)
        .env("XDG_STATE_HOME", home)
        .env("XDG_RUNTIME_DIR", home.join("missing"))
        .env("OMO_COMPUTER_BACKEND", "fake")
        .env("OMO_COMPUTER_FAKE_STOP_PATH", "live")
        .env("OMO_COMPUTER_CONSENT_FILE", &consent)
        .env(
            "OMO_COMPUTER_CONSENT_KEY",
            handed()["key"].as_str().expect("key"),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("engine");
    let mut input = child.stdin.take().expect("stdin");
    let mut output = BufReader::new(child.stdout.take().expect("stdout")).lines();
    let replies = [
        ("engine.hello", json!({})),
        ("session.open", json!({"reportMode": "object"})),
        ("displays", json!({})),
        ("click", json!({"x": 1, "y": 1})),
        ("diagnose", json!({})),
    ]
    .map(|(method, params)| {
        let request = json!({"jsonrpc": "2.0", "id": method, "method": method, "params": params});
        writeln!(input, "{request}").expect("request");
        let reply = output.next().expect("answered").expect("reply");
        serde_json::from_str(&reply).expect("JSON")
    });
    drop(input);
    assert!(child.wait().expect("exits").success());
    assert!(!home.join("missing").exists());
    replies.into()
}

#[cfg(target_os = "linux")]
#[test]
fn an_engine_without_a_runtime_directory_reads_and_says_why_it_takes_no_input() {
    let home = tempfile::tempdir().expect("home");
    let replies = without_a_runtime_directory(home.path());
    let answered: Vec<bool> = replies.iter().map(|r| r["error"].is_null()).collect();
    assert_eq!(answered, [true, true, true, false, true], "{replies:#?}");
    let fault = &replies[4]["result"]["consentFault"];
    assert_eq!(fault, "no_runtime_directory");
}

#[cfg(target_os = "linux")]
#[test]
fn the_users_stop_holds_without_a_runtime_directory() {
    let home = tempfile::tempdir().expect("home");
    let state = home.path().join("omo/computer-control");
    fs::create_dir_all(&state).expect("state");
    fs::write(state.join("global-stop"), "omo-global-stop-v1\n").expect("stopped");
    let replies = without_a_runtime_directory(home.path());
    assert_eq!(
        replies[1]["error"]["data"]["code"], "Suspended",
        "{replies:#?}"
    );
}
