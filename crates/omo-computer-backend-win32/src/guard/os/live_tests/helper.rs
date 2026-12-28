//! A second process: this test binary again, running one helper test that takes lines on stdin.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::Duration;

const PATIENCE: Duration = Duration::from_secs(20);
const REPLY: &str = "REPLY ";

pub struct Helper {
    pub child: Child,
    replies: Receiver<String>,
}

impl Helper {
    pub fn start(test: &str) -> Self {
        let mut child = Command::new(std::env::current_exe().expect("this test binary"))
            .args(["--ignored", "--exact", "--nocapture"])
            .arg(format!("guard::os::live_tests::{test}"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the helper starts");
        let stdout = child.stdout.take().expect("stdout");
        let (send, replies) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Some((_, reply)) = line.split_once(REPLY) {
                    if send.send(reply.to_owned()).is_err() {
                        return;
                    }
                }
            }
        });
        let helper = Self { child, replies };
        helper.expect_ok();
        helper
    }

    fn expect_ok(&self) {
        let reply = self.replies.recv_timeout(PATIENCE);
        assert_eq!(reply.as_deref(), Ok("ok"), "UNMEASURED: the helper refused");
    }

    /// Sends one line and waits until the helper did it.
    pub fn ask(&mut self, line: &str) {
        let stdin = self.child.stdin.as_mut().expect("stdin");
        writeln!(stdin, "{line}").expect("the helper listens");
        self.expect_ok();
    }

    /// One whole key tap, untagged like a person's.
    pub fn tap(&mut self, code: u16) {
        self.ask(&format!("tap {code} 0"));
    }

    pub fn tap_tagged(&mut self, code: u16, tag: usize) {
        self.ask(&format!("tap {code} {tag}"));
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        let stopped = self.child.kill().and_then(|()| self.child.wait());
        assert!(
            stopped.is_ok() || std::thread::panicking(),
            "helper cleanup: {stopped:?}"
        );
    }
}

/// The helper's side: answers `first`, then `serve` for each line until stdin ends.
pub fn answer(first: Result<(), String>, mut serve: impl FnMut(&str) -> Result<(), String>) {
    let reply = |result: Result<(), String>| match result {
        Ok(()) => println!("{REPLY}ok"),
        Err(why) => println!("{REPLY}{why}"),
    };
    reply(first);
    for line in std::io::stdin().lines().map_while(Result::ok) {
        reply(serve(&line));
    }
}
