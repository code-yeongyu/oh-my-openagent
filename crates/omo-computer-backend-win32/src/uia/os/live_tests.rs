//! The hosted live leg: a WPF fixture raises each of the four change kinds in turn and the
//! watcher must wake on each; with one handler left off, that handler's kind must time out
//! while another kind still wakes. Only the disposable hosted Windows job opts in.

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::time::Duration;

use omo_computer_core::ax::AxReader;
use omo_computer_core::backend::SettleSource;

use super::Server;
use crate::uia::handlers::{Handler, HandlerSet};
use crate::uia::seam::UiaServer;
use crate::uia::tests::wait_for;
use crate::uia::WinUia;

static FIXTURES: AtomicU32 = AtomicU32::new(0);
const FIXTURE: &str = include_str!("uia-settle-fixture.ps1");
const WAKE_MS: u64 = 5_000;
const SILENT_MS: u64 = 2_000;

// Acquire the directory before writing the script, and the child before parsing its greeting.
struct Resources {
    dir: PathBuf,
    child: Option<Child>,
}

impl Drop for Resources {
    fn drop(&mut self) {
        let stopped = self.child.as_mut().map(|child| {
            child.kill()?;
            child.wait()
        });
        let removed = std::fs::remove_dir_all(&self.dir);
        if matches!(stopped, Some(Err(_))) || removed.is_err() {
            eprintln!("fixture cleanup: child={stopped:?} directory={removed:?}");
            assert!(std::thread::panicking(), "fixture cleanup failed");
        }
    }
}

struct Fixture {
    resources: Resources,
    lines: Receiver<String>,
    next: u32,
    hwnd: u32,
}

impl Fixture {
    fn start() -> Self {
        for (key, value) in [
            ("GITHUB_ACTIONS", "true"),
            ("RUNNER_ENVIRONMENT", "github-hosted"),
            ("RUNNER_OS", "Windows"),
            ("OMO_UIA_FIXTURE", "1"),
        ] {
            assert_eq!(
                std::env::var(key).as_deref(),
                Ok(value),
                "UNMEASURED: {key}"
            );
        }
        let temp = PathBuf::from(std::env::var_os("RUNNER_TEMP").expect("runner temp"));
        let dir = temp.join(format!(
            "omo-uia-fixture-{}-{}",
            std::process::id(),
            FIXTURES.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&dir).expect("fresh fixture dir");
        let mut resources = Resources { dir, child: None };
        let script = resources.dir.join("fixture.ps1");
        std::fs::write(&script, FIXTURE).expect("fixture script");
        let child = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-STA", "-File"])
            .arg(&script)
            .arg(&resources.dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .expect("fixture starts");
        let child = resources.child.insert(child);
        let stdout = child.stdout.take().expect("stdout");
        let (send, lines) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if send.send(line).is_err() {
                    return;
                }
            }
        });
        let shown = lines
            .recv_timeout(Duration::from_secs(60))
            .expect("UNMEASURED: fixture window not shown");
        let hwnd = shown
            .strip_prefix("HWND ")
            .and_then(|n| n.trim().parse().ok())
            .expect("HWND line");
        let owner = super::owner::of(hwnd).expect("fixture window owner");
        assert_eq!(owner.pid, child.id(), "reject a foreign window");
        assert!(child.try_wait().expect("fixture status").is_none());
        Self {
            resources,
            lines,
            next: 1,
            hwnd,
        }
    }

    /// Writes the next numbered command file; the fixture picks it up on its timer.
    fn send(&mut self, command: &str) {
        let dir = &self.resources.dir;
        let staged = dir.join(format!("{}.tmp", self.next));
        std::fs::write(&staged, command).expect("command staged");
        std::fs::rename(&staged, dir.join(format!("{}.cmd", self.next))).expect("command posted");
        self.next += 1;
        let done = self
            .lines
            .recv_timeout(Duration::from_secs(10))
            .expect("fixture answered");
        assert_eq!(done, format!("DONE {command}"));
    }
}

const LEGS: [(&str, &str); 4] = [
    ("automation", "AutomationEvent:Invoke_Invoked"),
    ("property", "PropertyChanged:Name"),
    ("structure", "StructureChanged"),
    ("focus", "FocusChanged"),
];

#[test]
#[ignore = "requires the disposable hosted Windows UIA job"]
fn uia_live_each_handler_wakes_the_watch() {
    let mut fixture = Fixture::start();
    let window = fixture.hwnd.to_string();
    let mut uia = WinUia::new(Server::start().expect("UIA thread"));
    uia.busy(&window).expect("arms the watch");
    assert!(uia.watch.armed(fixture.hwnd), "all four handlers took");
    let root = uia.root(&window).expect("read the fixture via UIA");
    assert_eq!(root.node.title.as_deref(), Some("omo-uia-settle-fixture"));
    let mut missed = Vec::new();
    for (command, prefix) in LEGS {
        fixture.send(command);
        let waited = wait_for(&mut uia, (&window, prefix), WAKE_MS);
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
#[ignore = "requires the disposable hosted Windows UIA job"]
fn uia_live_a_missing_handler_leaves_its_kind_silent() {
    let mut fixture = Fixture::start();
    let window = fixture.hwnd.to_string();
    let mut uia = WinUia::new(Server::start().expect("UIA thread"));
    let without = HandlerSet::ALL.without(HandlerSet::of(&[Handler::Structure]));
    let took = uia.server_mut().watch(fixture.hwnd, without);
    assert_eq!(took, without);
    fixture.send("structure");
    let silent = wait_for(&mut uia, (&window, "StructureChanged"), SILENT_MS);
    fixture.send("property");
    let control = wait_for(&mut uia, (&window, "PropertyChanged:Name"), WAKE_MS);
    println!(
        "LEG uia-settle-control structure_without_handler={} property_control={}",
        silent.is_none(),
        control.is_some()
    );
    assert_eq!(silent, None, "no structure handler, no structure wake");
    assert!(control.is_some(), "the other handlers still wake");
}
