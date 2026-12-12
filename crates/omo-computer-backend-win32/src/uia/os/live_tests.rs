//! The hosted live leg: a WPF fixture raises each of the four change kinds in turn and the
//! watcher must wake on each; with one handler left off, that handler's kind must time out
//! while another kind still wakes. Run with `--ignored` on an interactive Windows desktop.

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use omo_computer_core::backend::SettleSource;

use super::Server;
use crate::uia::handlers::{Handler, HandlerSet};
use crate::uia::seam::UiaServer;
use crate::uia::WinUia;

static FIXTURES: AtomicU32 = AtomicU32::new(0);
const FIXTURE: &str = include_str!("uia-settle-fixture.ps1");
const WAKE_MS: u64 = 5_000;
const SILENT_MS: u64 = 2_000;

struct Fixture {
    child: Child,
    lines: Receiver<String>,
    dir: PathBuf,
    next: u32,
    hwnd: u32,
}

impl Fixture {
    fn start() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "omo-uia-fixture-{}-{}",
            std::process::id(),
            FIXTURES.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).expect("fixture dir");
        let script = dir.join("fixture.ps1");
        std::fs::write(&script, FIXTURE).expect("fixture script");
        let mut child = Command::new("powershell.exe")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File"])
            .arg(&script)
            .arg(&dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("fixture starts");
        let stdout = child.stdout.take().expect("stdout");
        let stderr = child.stderr.take().expect("stderr");
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                eprintln!("[fixture] {line}");
            }
        });
        let (send, lines) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if send.send(line).is_err() {
                    return;
                }
            }
        });
        let shown = match lines.recv_timeout(Duration::from_secs(60)) {
            Ok(line) => line,
            Err(timeout) => {
                let status = child.try_wait();
                let _ = child.kill();
                panic!("fixture window not shown ({timeout}); fixture exit: {status:?}");
            }
        };
        let hwnd = shown
            .strip_prefix("HWND ")
            .and_then(|n| n.trim().parse().ok())
            .expect("HWND line");
        Self {
            child,
            lines,
            dir,
            next: 1,
            hwnd,
        }
    }

    /// Writes the next numbered command file; the fixture picks it up on its timer.
    fn post(&mut self, command: &str) {
        let staged = self.dir.join(format!("{}.tmp", self.next));
        std::fs::write(&staged, command).expect("command staged");
        std::fs::rename(&staged, self.dir.join(format!("{}.cmd", self.next)))
            .expect("command posted");
        self.next += 1;
    }

    fn send(&mut self, command: &str) {
        self.post(command);
        let done = self
            .lines
            .recv_timeout(Duration::from_secs(10))
            .expect("fixture answered");
        assert_eq!(done, format!("DONE {command}"));
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.post("quit");
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Waits for an event of `window` whose kind starts with `prefix`; the elapsed ms, or `None`.
fn woke(uia: &mut WinUia<Server>, window: &str, prefix: &str, within_ms: u64) -> Option<u64> {
    let start = Instant::now();
    let until = uia.server().now_ms() + within_ms;
    while let Ok(Some(event)) = uia.wait_event(until) {
        if event.window == window && event.kind.starts_with(prefix) {
            return u64::try_from(start.elapsed().as_millis()).ok();
        }
    }
    None
}

const LEGS: [(&str, &str); 4] = [
    ("automation", "AutomationEvent:Invoke_Invoked"),
    ("property", "PropertyChanged:Name"),
    ("structure", "StructureChanged"),
    ("focus", "FocusChanged"),
];

#[test]
#[ignore = "live: needs an interactive Windows desktop; the hosted leg runs it with --ignored"]
fn uia_live_each_handler_wakes_the_watch() {
    let mut fixture = Fixture::start();
    let window = fixture.hwnd.to_string();
    let mut uia = WinUia::new(Server::start().expect("UIA thread"));
    uia.busy(&window).expect("arms the watch");
    assert!(uia.watch.armed(fixture.hwnd), "all four handlers took");
    let mut missed = Vec::new();
    for (command, prefix) in LEGS {
        fixture.send(command);
        let waited = woke(&mut uia, &window, prefix, WAKE_MS);
        println!(
            "LEG uia-settle {command} kind={prefix} woke={} ms={}",
            waited.is_some(),
            waited.unwrap_or(WAKE_MS)
        );
        if waited.is_none() {
            missed.push(command);
        }
    }
    assert!(missed.is_empty(), "no wake for {missed:?}");
}

#[test]
#[ignore = "live: needs an interactive Windows desktop; the hosted leg runs it with --ignored"]
fn uia_live_a_missing_handler_leaves_its_kind_silent() {
    let mut fixture = Fixture::start();
    let window = fixture.hwnd.to_string();
    let mut uia = WinUia::new(Server::start().expect("UIA thread"));
    let without = HandlerSet::ALL.without(HandlerSet::of(&[Handler::Structure]));
    let took = uia.server_mut().watch(fixture.hwnd, without);
    assert_eq!(took, without);
    fixture.send("structure");
    let silent = woke(&mut uia, &window, "StructureChanged", SILENT_MS);
    fixture.send("property");
    let control = woke(&mut uia, &window, "PropertyChanged:Name", WAKE_MS);
    println!(
        "LEG uia-settle-control structure_without_handler={} property_control={}",
        silent.is_none(),
        control.is_some()
    );
    assert_eq!(silent, None, "no structure handler, no structure wake");
    assert!(control.is_some(), "the other handlers still wake");
}
