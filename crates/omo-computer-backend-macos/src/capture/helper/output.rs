//! The helper's output as a reader that never waits without a limit: a thread takes the bytes from
//! the pipe, and the session waits for them under its guard.

use std::io::{self, BufRead, Read};
use std::sync::mpsc::{sync_channel, Receiver};
use std::thread;
use std::time::Duration;

use crate::guard::GuardView;
use crate::wait;

/// The helper gives one screenshot up after 5 s and then still answers.
const SILENT_AFTER: Duration = Duration::from_secs(7);
const CHUNK_BYTES: usize = 64 * 1024;
/// Chunks the thread reads ahead.
const AHEAD: usize = 4;

pub struct HelperOutput {
    chunks: Receiver<io::Result<Vec<u8>>>,
    chunk: Vec<u8>,
    at: usize,
    guard: GuardView,
}

impl HelperOutput {
    /// Reads `output` until it ends or this is dropped. The thread ends with the pipe, so the
    /// owner has to end the helper.
    ///
    /// # Errors
    /// The thread did not start.
    pub fn read_from(mut output: impl Read + Send + 'static, guard: GuardView) -> io::Result<Self> {
        let (send, chunks) = sync_channel(AHEAD);
        thread::Builder::new()
            .name("capture-pipe".into())
            .spawn(move || loop {
                let mut chunk = vec![0; CHUNK_BYTES];
                let read = output.read(&mut chunk);
                let is_last = !matches!(read, Ok(1..));
                let read = read.map(|length| {
                    chunk.truncate(length);
                    chunk
                });
                if send.send(read).is_err() || is_last {
                    return;
                }
            })?;
        Ok(Self {
            chunks,
            chunk: Vec::new(),
            at: 0,
            guard,
        })
    }
}

impl BufRead for HelperOutput {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        if self.at == self.chunk.len() {
            self.chunk = wait::reply(&self.chunks, SILENT_AFTER, &self.guard)
                .map_err(|none| io::Error::other(format!("no reply: {none:?}")))??;
            self.at = 0;
        }
        Ok(&self.chunk[self.at..])
    }

    fn consume(&mut self, amount: usize) {
        self.at += amount;
    }
}

impl Read for HelperOutput {
    fn read(&mut self, into: &mut [u8]) -> io::Result<usize> {
        let mut from = self.fill_buf()?;
        let length = from.read(into)?;
        self.consume(length);
        Ok(length)
    }
}
