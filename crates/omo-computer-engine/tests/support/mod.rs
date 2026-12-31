//! The real engine process on its scripted desktop, driven over stdio.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Mutex, PoisonError};

use serde_json::{json, Value};

/// One spawn at a time. macOS has no `pipe2`, so `std` marks a new pipe close-on-exec in a second step,
/// and an engine spawned in between inherits the write end of its sibling's stdin. The sibling then
/// never sees its EOF, and holds the lease until the idle deadline.
static SPAWN: Mutex<()> = Mutex::new(());

pub struct Engine {
    pub child: Child,
    pub input: ChildStdin,
    pub output: BufReader<ChildStdout>,
    /// What the desktop saw, one line per effect.
    pub sink: PathBuf,
    /// The machine's foreground slot; the file exists while a lease is held.
    pub slot: PathBuf,
    /// Held for its files.
    pub _root: tempfile::TempDir,
}

impl Engine {
    /// An engine with an open session, an armed stop path and the user's grant.
    pub fn granted(scenario: &Value) -> Self {
        Self::granted_with(scenario, Stdio::inherit())
    }

    pub fn granted_with(scenario: &Value, stderr: Stdio) -> Self {
        let root = tempfile::tempdir().expect("runtime");
        let desktop = root.path().join("scenario.json");
        fs::write(&desktop, scenario.to_string()).expect("scenario");
        let spawning = SPAWN.lock().unwrap_or_else(PoisonError::into_inner);
        let mut child = Command::new(env!("CARGO_BIN_EXE_omo-computer-engine"))
            .arg("--stdio")
            .env_clear()
            .env("HOME", root.path())
            .env("OMO_COMPUTER_RUNTIME_DIR", root.path())
            .env("OMO_COMPUTER_BACKEND", "fake")
            .env("OMO_COMPUTER_FAKE_STOP_PATH", "live")
            .env("OMO_COMPUTER_FAKE_SCENARIO", &desktop)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(stderr)
            .spawn()
            .expect("engine");
        drop(spawning);
        let sink = root.path().join(format!("fake-sink-{}.log", child.id()));
        let slot = root
            .path()
            .join(omo_computer_session::lease::LEASE_DIR)
            .join("control-slot.json");
        let mut engine = Self {
            input: child.stdin.take().expect("stdin"),
            output: BufReader::new(child.stdout.take().expect("stdout")),
            child,
            sink,
            slot,
            _root: root,
        };
        engine.call(
            "session.open",
            json!({"reportMode":"object", "telemetry": true}),
        );
        engine.call("stopPath.start", json!({}));
        let grant = json!({"reason":"visit", "confirmationId":"test"});
        engine.call("control.grant", grant);
        engine
    }

    pub fn send(&mut self, message: &Value) {
        writeln!(self.input, "{message}").expect("request");
    }

    pub fn reply(&mut self) -> Value {
        let mut line = String::new();
        self.output.read_line(&mut line).expect("reply");
        serde_json::from_str(&line).expect("JSON")
    }

    /// A call that has to succeed.
    pub fn call(&mut self, method: &str, params: Value) -> Value {
        self.send(&json!({"jsonrpc":"2.0", "id":1, "method":method, "params":params}));
        let mut reply = self.reply();
        assert!(reply.get("result").is_some(), "{method}: {reply}");
        reply["result"].take()
    }

    /// Clicks in the window on the other Space, which takes the lease.
    pub fn visit(&mut self) {
        self.call("capture", json!({"target":"2"}));
        let click = json!({"target":"2", "delivery":"foreground", "x":5, "y":5});
        self.call("click", click);
    }

    pub fn desktop(&self) -> String {
        fs::read_to_string(&self.sink).expect("desktop events")
    }
}

/// A scenario of the fake backend's fixtures.
pub fn fixture(name: &str) -> Value {
    let path: &Path = &omo_computer_backend_fake::fixtures_dir().join(name);
    serde_json::from_str(&fs::read_to_string(path).expect("fixture")).expect("JSON")
}
