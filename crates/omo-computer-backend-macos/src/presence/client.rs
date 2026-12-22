//! One direct child on a line pipe. After a fault its replies no longer match its requests, so
//! the owner drops the client instead of reading on.

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, Sender, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use super::wire::{Reply, Request};
use super::PresenceFault;
use crate::guard::GuardView;
use crate::wait::{self, NoReply};

const MAX_REPLY_BYTES: u64 = 16 * 1024;

pub(super) struct Client {
    child: Child,
    requests: Option<Sender<Vec<u8>>>,
    replies: Receiver<Result<Reply, PresenceFault>>,
    worker: Option<JoinHandle<()>>,
}

impl Client {
    pub fn spawn(command: &mut Command) -> Result<Self, PresenceFault> {
        let child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| PresenceFault::NotStarted)?;
        let (requests, queued) = channel::<Vec<u8>>();
        let (answered, replies) = channel();
        // Owns the child from here on: an early return kills and reaps it.
        let mut client = Self {
            child,
            requests: Some(requests),
            replies,
            worker: None,
        };
        let pipes = (client.child.stdin.take(), client.child.stdout.take());
        let (Some(mut stdin), Some(stdout)) = pipes else {
            return Err(PresenceFault::NotStarted);
        };
        let mut stdout = BufReader::new(stdout);
        let worker = thread::Builder::new()
            .name("presence-pipe".into())
            .spawn(move || {
                for request in queued {
                    let reply = exchange(&mut stdin, &mut stdout, &request);
                    let lost = reply.is_err();
                    if answered.send(reply).is_err() || lost {
                        break;
                    }
                }
            });
        client.worker = Some(worker.map_err(|_| PresenceFault::NotStarted)?);
        Ok(client)
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    /// Whether the helper still runs. Its panels go with it.
    pub fn is_running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// Never waits: the pipe has a thread of its own.
    pub fn send(&self, request: &Request<'_>) -> Result<(), PresenceFault> {
        let mut line = serde_json::to_vec(request).map_err(|_| PresenceFault::Protocol)?;
        line.push(b'\n');
        let requests = self.requests.as_ref().ok_or(PresenceFault::HelperGone)?;
        requests.send(line).map_err(|_| PresenceFault::HelperGone)
    }

    /// The next reply, waited for.
    pub fn reply(&self, limit: Duration, guard: &GuardView) -> Result<Reply, PresenceFault> {
        wait::reply(&self.replies, limit, guard).map_err(|none| match none {
            NoReply::Timeout => PresenceFault::Timeout,
            NoReply::Interrupted => PresenceFault::Interrupted,
            NoReply::Gone => PresenceFault::HelperGone,
        })?
    }

    /// The next reply when it is there.
    pub fn try_reply(&self) -> Option<Result<Reply, PresenceFault>> {
        match self.replies.try_recv() {
            Ok(reply) => Some(reply),
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => Some(Err(PresenceFault::HelperGone)),
        }
    }
}

fn exchange(
    stdin: &mut impl Write,
    stdout: &mut impl BufRead,
    request: &[u8],
) -> Result<Reply, PresenceFault> {
    let gone = |_| PresenceFault::HelperGone;
    stdin.write_all(request).map_err(gone)?;
    let mut line = Vec::new();
    let mut bounded = stdout.take(MAX_REPLY_BYTES);
    if bounded.read_until(b'\n', &mut line).map_err(gone)? == 0 {
        return Err(PresenceFault::HelperGone);
    }
    serde_json::from_slice(&line).map_err(|_| PresenceFault::Protocol)
}

impl Drop for Client {
    fn drop(&mut self) {
        self.requests.take();
        // Killing first ends a read the worker is blocked in.
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
