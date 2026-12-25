//! `--stdio`: one JSON-RPC message per line in, one reply line out, until stdin closes. Lines
//! are read as raw bytes, so a line that is not UTF-8 answers -32700 and the loop goes on.
//!
//! The reader goes one line ahead of the running call. A `$/cancel` read there ends the call at its
//! next wait and the reader goes on; any other line waits for the loop, and a cancel behind it too.
//! A host that wants to cancel a call therefore sends no further request before its reply.
//!
//! The end of the input is seen at once, whatever waits before it: the host is gone, or has no use for
//! more. It cancels the running call, and no request behind that call is run. Without an open session
//! nothing can be sent or has to be given back, so there everything that was asked is answered. An
//! engine that hangs all the same ends itself after [`OUTLIVES_HOST`].

use std::io::{self, BufRead, Read, Write};
use std::process::{self, ExitCode};
use std::sync::mpsc::{channel, sync_channel, Receiver, RecvTimeoutError, Sender, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use omo_computer_core::hello::Limits;
use omo_computer_core::params::RequestId;
use omo_computer_core::paths::{self, RootsUnavailable};
use omo_computer_core::results::ConsentFault;
use omo_computer_session::consent::ConsentFile;
use omo_computer_session::Session;

use crate::launch::Launch;
use crate::running::{head, Head, Running};
use crate::{route, rpc};

/// How long the process may go on after its input ended: what the SDK gives a closing engine before it
/// kills it (`closeGraceMs`). The OS takes the locks from a process that ended, not from one that hangs.
const OUTLIVES_HOST: Duration = Duration::from_secs(3);

pub fn run(launch: &Launch) -> ExitCode {
    let registered = match route::backend(launch.vars()) {
        Ok(registered) => registered,
        Err(error) => {
            omo_computer_core::log::line(format_args!("omo-computer-engine: {error}"));
            return ExitCode::from(2);
        }
    };
    let mut session = match paths::resolve(|name| launch.get(name)) {
        Ok(roots) => {
            let mut session = Session::for_roots(registered.backend, &roots);
            if let Some(path) = launch.get(route::CONSENT_FILE_SEAM) {
                let key = launch.get(route::CONSENT_KEY_SEAM);
                let file = ConsentFile::new(path.into(), key.as_deref());
                session.set_consent_source(Box::new(file));
            }
            session
        }
        // Nothing can be locked there, so no input goes out. The host still has to be able to ask why.
        Err(RootsUnavailable::NoRuntimeDir { state }) => {
            Session::read_only(registered.backend, &state, ConsentFault::NoRuntimeDirectory)
        }
        Err(error) => {
            omo_computer_core::log::line(format_args!(
                "omo-computer-engine: state directory unavailable: {error}"
            ));
            return ExitCode::from(2);
        }
    };
    if let Some(guard) = registered.guard {
        session.set_input_guard(guard);
    }
    match serve(
        &mut session,
        io::BufReader::new(io::stdin()),
        &mut io::stdout(),
        || end_overdue(thread::sleep, |code| process::exit(code)),
    ) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            omo_computer_core::log::line(format_args!("omo-computer-engine: stdio: {error}"));
            ExitCode::FAILURE
        }
    }
}

/// Says nothing: the host that would read it is gone, and a write to its pipe can block or fail.
fn end_overdue(wait: impl FnOnce(Duration), exit: impl FnOnce(i32)) {
    wait(OUTLIVES_HOST);
    exit(1);
}

enum Event {
    Line(Vec<u8>, Option<RequestId>),
    InputClosed(io::Result<()>),
    Flushed(io::Result<()>),
}

/// `host_gone` runs on a thread of its own once the input has ended, whatever the loop still does.
///
/// # Errors
/// Starting a worker, reading the input or writing a reply failed.
pub fn serve(
    session: &mut Session,
    input: impl BufRead + Send + 'static,
    output: &mut (impl Write + Send),
    host_gone: impl FnOnce() + Send + 'static,
) -> io::Result<()> {
    let (events, inbox) = sync_channel(0);
    let (advance, permit) = sync_channel(1);
    let incoming = events.clone();
    let running = Arc::new(Running::new(session.cancel_handle()));
    let reading = Arc::clone(&running);
    let (read, lines) = channel();
    // A broken output must not force us to join a reader blocked on stdin.
    thread::Builder::new().spawn(move || {
        let result = read_lines(input, &read);
        reading.host_gone();
        if let Err(error) = result {
            let _ = read.send(Err(error));
        }
        drop(read);
        host_gone();
    })?;
    let hearing = Arc::clone(&running);
    thread::Builder::new().spawn(move || {
        let result = hand_over(&lines, &incoming, &permit, &hearing);
        let _ = incoming.send(Event::InputClosed(result));
    })?;
    thread::scope(|scope| {
        let (send, replies) = sync_channel::<String>(1);
        thread::Builder::new().spawn_scoped(scope, move || {
            for reply in replies {
                let result = writeln!(output, "{reply}").and_then(|()| output.flush());
                if events.send(Event::Flushed(result)).is_err() {
                    break;
                }
            }
        })?;
        drive(session, inbox, advance, send, &running)
    })
}

/// Reads to the end of the input, whether or not anybody has taken the lines yet. They wait in memory
/// without a bound: the host is trusted and sends one request at a time.
fn read_lines(mut input: impl BufRead, lines: &Sender<io::Result<Vec<u8>>>) -> io::Result<()> {
    let limit = Limits::local().max_request_bytes as usize;
    loop {
        let mut line = Vec::new();
        let mut frame = input.by_ref().take(limit as u64 + 1);
        if frame.read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        if line.last() == Some(&b'\n') {
            line.pop();
        } else if line.len() > limit {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "request too large",
            ));
        }
        if !line.trim_ascii().is_empty() && lines.send(Ok(line)).is_err() {
            return Ok(());
        }
    }
}

/// Hands the loop one line ahead of the running call, and hears the cancels in between.
fn hand_over(
    lines: &Receiver<io::Result<Vec<u8>>>,
    incoming: &SyncSender<Event>,
    permit: &Receiver<()>,
    running: &Running,
) -> io::Result<()> {
    for line in lines {
        let line = line?;
        match head(&line) {
            Head::Cancel(id) => running.cancel(&id),
            Head::Line(id) => {
                if incoming.send(Event::Line(line, id)).is_err() || permit.recv().is_err() {
                    break;
                }
            }
        }
    }
    Ok(())
}

fn drive(
    session: &mut Session,
    inbox: Receiver<Event>,
    advance: SyncSender<()>,
    replies: SyncSender<String>,
    running: &Running,
) -> io::Result<()> {
    // One line of lookahead lets EOF close the session during the final write. Never
    // dispatch that line until the preceding reply has been flushed successfully.
    let mut pending = None;
    let mut writing = false;
    loop {
        let event = match session.expire_idle() {
            Some(wait) => match inbox.recv_timeout(wait) {
                Ok(event) => event,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => return Err(worker_stopped()),
            },
            None => inbox.recv().map_err(|_| worker_stopped())?,
        };
        match event {
            Event::Line(line, id) => pending = Some((line, id)),
            Event::Flushed(result) => {
                result?;
                writing = false;
            }
            Event::InputClosed(result) => {
                // The release a turn ends with. No request is left to answer, so the exit code says
                // when the desktop did not come back.
                session.control_revoke();
                let returned = session.desktop_returned();
                let closed = session.close();
                if writing {
                    let Ok(Event::Flushed(flushed)) = inbox.recv() else {
                        return Err(worker_stopped());
                    };
                    flushed?;
                }
                result?;
                return returned.and(closed).map_err(|refusal| {
                    let code = refusal.code.wire();
                    io::Error::other(format!("the desktop was not given back: {code}"))
                });
            }
        }
        if !writing {
            if let Some((line, id)) = pending.take() {
                // Before the reader may go on: the cancel can be the very next line.
                let has_host = running.begin(id);
                advance.try_send(()).map_err(|_| worker_stopped())?;
                let reply = (has_host || !session.is_open())
                    .then(|| rpc::handle_line(session, &line))
                    .flatten();
                running.end();
                session.call_over();
                if let Some(reply) = reply {
                    replies.try_send(reply).map_err(|_| worker_stopped())?;
                    writing = true;
                }
            }
        }
    }
}

fn worker_stopped() -> io::Error {
    io::Error::other("stdio worker stopped unexpectedly")
}

#[cfg(test)]
mod tests;
