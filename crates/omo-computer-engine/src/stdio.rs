//! `--stdio`: one JSON-RPC message per line in, one reply line out, until stdin closes. Lines
//! are read as raw bytes, so a line that is not UTF-8 answers -32700 and the loop goes on.
//!
//! The reader goes one line ahead of the running call. A `$/cancel` read there ends the call at its
//! next wait and the reader goes on; any other line waits for the loop, and a cancel behind it too.
//! A host that wants to cancel a call therefore sends no further request before its reply.

use std::io::{self, BufRead, Read, Write};
use std::process::ExitCode;
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::sync::Arc;
use std::thread;

use omo_computer_core::hello::Limits;
use omo_computer_core::params::RequestId;
use omo_computer_core::paths::{self, RootsUnavailable};
use omo_computer_core::results::ConsentFault;
use omo_computer_session::consent::ConsentFile;
use omo_computer_session::Session;

use crate::launch::Launch;
use crate::running::{head, Head, Running};
use crate::{route, rpc};

pub fn run(launch: &Launch) -> ExitCode {
    let registered = match route::backend(launch.vars()) {
        Ok(registered) => registered,
        Err(error) => {
            eprintln!("omo-computer-engine: {error}");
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
            eprintln!("omo-computer-engine: state directory unavailable: {error}");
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
    ) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("omo-computer-engine: stdio: {error}");
            ExitCode::FAILURE
        }
    }
}

enum Event {
    Line(Vec<u8>, Option<RequestId>),
    InputClosed(io::Result<()>),
    Flushed(io::Result<()>),
}

/// # Errors
/// Starting a worker, reading the input or writing a reply failed.
pub fn serve(
    session: &mut Session,
    input: impl BufRead + Send + 'static,
    output: &mut (impl Write + Send),
) -> io::Result<()> {
    let (events, inbox) = sync_channel(0);
    let (advance, permit) = sync_channel(1);
    let incoming = events.clone();
    let running = Arc::new(Running::new(session.cancel_handle()));
    let reading = Arc::clone(&running);
    // A broken output must not force us to join a reader blocked on stdin.
    thread::Builder::new().spawn(move || {
        let result = read_lines(input, &incoming, permit, &reading);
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

fn read_lines(
    mut input: impl BufRead,
    incoming: &SyncSender<Event>,
    permit: Receiver<()>,
    running: &Running,
) -> io::Result<()> {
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
        if line.trim_ascii().is_empty() {
            continue;
        }
        match head(&line) {
            Head::Cancel(id) => running.cancel(&id),
            Head::Line(id) => {
                if incoming.send(Event::Line(line, id)).is_err() || permit.recv().is_err() {
                    return Ok(());
                }
            }
        }
    }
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
                running.begin(id);
                advance.try_send(()).map_err(|_| worker_stopped())?;
                let reply = rpc::handle_line(session, &line);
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
mod tests {
    use omo_computer_backend_fake::{FakeBackend, StopPathScript};
    use omo_computer_core::paths::Roots;
    use serde_json::Value;

    use super::*;

    #[test]
    fn unterminated_input_stops_at_the_request_limit() {
        let backend = FakeBackend::from_json("{}").expect("empty scenario");
        let mut session = Session::new(Box::new(backend));
        let oversized = io::repeat(b'x').take(u64::from(Limits::local().max_request_bytes) + 1);
        let mut output = Vec::new();
        let error = serve(&mut session, io::BufReader::new(oversized), &mut output)
            .expect_err("oversized frame");
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(output.is_empty());
    }

    #[test]
    fn stdin_eof_with_a_held_lease_writes_exactly_one_lease_end() {
        let dir = tempfile::tempdir().expect("tempdir");
        let roots = Roots {
            state: dir.path().join("state"),
            runtime: dir.path().join("run"),
        };
        let backend = FakeBackend::from_json("{}")
            .expect("empty scenario")
            .with_stop_path(StopPathScript::Live);
        let mut session = Session::for_roots(Box::new(backend), &roots);
        let input = concat!(
            r#"{"jsonrpc":"2.0","id":1,"method":"session.open","params":{"reportMode":"object"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":2,"method":"stopPath.start","params":{}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":3,"method":"control.grant","params":{"reason":"eof"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":4,"method":"control.acquire","params":{}}"#,
            "\n",
        );
        let mut output = Vec::new();
        serve(
            &mut session,
            io::BufReader::new(io::Cursor::new(input.as_bytes().to_vec())),
            &mut output,
        )
        .expect("the EOF loop settles");
        let telemetry =
            std::fs::read_to_string(roots.state.join("telemetry.jsonl")).expect("telemetry file");
        assert_eq!(
            telemetry.lines().collect::<Vec<_>>(),
            [r#"{"kind":"lease_end","reason":"released"}"#]
        );
        let replies = String::from_utf8(output).expect("replies are UTF-8");
        assert_eq!(replies.lines().count(), 4, "{replies}");
        let last: Value =
            serde_json::from_str(replies.lines().last().expect("reply")).expect("json");
        assert_eq!(last["result"]["active"], Value::Bool(true));
    }

    #[test]
    fn a_non_utf8_line_answers_a_parse_error_and_the_loop_goes_on() {
        let backend = FakeBackend::from_json("{}").expect("empty scenario");
        let mut session = Session::new(Box::new(backend));
        let mut input = vec![0xff, 0xfe, b'\n'];
        input.extend_from_slice(br#"{"jsonrpc":"2.0","id":2,"method":"capabilities","params":{}}"#);
        input.push(b'\n');
        let mut output = Vec::new();
        serve(&mut session, io::Cursor::new(input), &mut output)
            .expect("the loop survives the bad line");
        let replies: Vec<Value> = String::from_utf8(output)
            .expect("replies are UTF-8")
            .lines()
            .map(|line| serde_json::from_str(line).expect("each reply is JSON"))
            .collect();
        assert_eq!(replies.len(), 2, "{replies:?}");
        assert_eq!(replies[0]["error"]["code"], rpc::PARSE_ERROR);
        assert_eq!(
            (
                replies[1]["id"].clone(),
                replies[1]["result"]["backend"].clone()
            ),
            (2.into(), "fake".into())
        );
    }
}
