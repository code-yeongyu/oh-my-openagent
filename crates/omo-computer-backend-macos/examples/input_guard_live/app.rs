//! The app in front (`hosted-macos-guard-fixture.swift`): it prints every key press and click it gets.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::Duration;

use super::post::now_ns;

const ARRIVES: Duration = Duration::from_secs(10);

pub struct App {
    child: Child,
    /// What it got, and when the line was read.
    lines: Receiver<(u64, String)>,
    pub center: (f64, f64),
}

impl App {
    /// Starts it and waits until its window has the keyboard.
    pub fn start(fixture: &str, mode: Option<&str>) -> Result<Self, String> {
        let mut child = Command::new(fixture)
            .args(mode)
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|error| error.to_string())?;
        let stdout = child.stdout.take().ok_or("no fixture output")?;
        let (send, lines) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if send.send((now_ns(), line)).is_err() {
                    return;
                }
            }
        });
        let mut app = Self {
            child,
            lines,
            center: (0.0, 0.0),
        };
        let ready = app
            .next(ARRIVES)
            .ok_or("the fixture never took the keyboard")?
            .1;
        let mut words = ready.split(' ').skip(1).map(str::parse::<f64>);
        let (Some(Ok(x)), Some(Ok(y))) = (words.next(), words.next()) else {
            return Err(format!("no fixture position: {ready}"));
        };
        app.center = (x, y);
        Ok(app)
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn next(&self, within: Duration) -> Option<(u64, String)> {
        self.lines.recv_timeout(within).ok()
    }

    /// Reads up to `last`, which was posted after everything in question: what came before it, and
    /// when it came itself.
    pub fn until(&self, last: &str) -> Result<(Vec<String>, u64), String> {
        let mut before = Vec::new();
        loop {
            let (at, line) = self
                .next(ARRIVES)
                .ok_or_else(|| format!("`{last}` never came; got {before:?}"))?;
            if line == last {
                return Ok((before, at));
            }
            before.push(line);
        }
    }
}

impl Drop for App {
    fn drop(&mut self) {
        if let Err(error) = self.child.kill().and_then(|()| self.child.wait()) {
            eprintln!("the fixture did not stop: {error}");
        }
    }
}
