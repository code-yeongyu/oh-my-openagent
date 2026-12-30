use omo_computer_backend_fake::{FakeBackend, StopPathScript};
use omo_computer_core::backend::Backend;
use omo_computer_core::paths::Roots;
use omo_computer_core::results::Diagnosis;
use serde_json::Value;

use super::*;

#[test]
fn unterminated_input_stops_at_the_request_limit() {
    let backend = FakeBackend::from_json("{}").expect("empty scenario");
    let mut session = Session::new(Box::new(backend));
    let oversized = io::repeat(b'x').take(u64::from(Limits::local().max_request_bytes) + 1);
    let mut output = Vec::new();
    let error = serve(
        &mut session,
        io::BufReader::new(oversized),
        &mut output,
        || {},
    )
    .expect_err("oversized frame");
    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert!(output.is_empty());
}

/// The telemetry file of a session that said `telemetry` and held a lease when stdin ended.
fn telemetry_after_eof(telemetry: bool) -> Option<String> {
    let dir = tempfile::tempdir().expect("tempdir");
    let roots = Roots {
        state: dir.path().join("state"),
        runtime: dir.path().join("run"),
    };
    let backend = FakeBackend::from_json("{}")
        .expect("empty scenario")
        .with_stop_path(StopPathScript::Live);
    let mut session = Session::for_roots(Box::new(backend), &roots);
    let (input, mut asked) = io::pipe().expect("stdin");
    let (answered, mut output) = io::pipe().expect("stdout");
    let open = format!(
        r#"{{"jsonrpc":"2.0","id":1,"method":"session.open","params":{{"reportMode":"object","telemetry":{telemetry}}}}}"#
    );
    let rest = concat!(
        "\n",
        r#"{"jsonrpc":"2.0","id":2,"method":"stopPath.start","params":{}}"#,
        "\n",
        r#"{"jsonrpc":"2.0","id":3,"method":"control.grant","params":{"reason":"eof"}}"#,
        "\n",
        r#"{"jsonrpc":"2.0","id":4,"method":"control.acquire","params":{}}"#,
        "\n",
    );
    let requests = format!("{open}{rest}");
    // The input ends once the lease is held.
    let host = thread::spawn(move || {
        asked.write_all(requests.as_bytes()).expect("requests");
        let answers = io::BufReader::new(answered).lines().take(4);
        let replies: Vec<String> = answers.map(|line| line.expect("UTF-8")).collect();
        drop(asked);
        replies
    });
    serve(&mut session, io::BufReader::new(input), &mut output, || {})
        .expect("the EOF loop settles");
    let replies = host.join().expect("host");
    assert_eq!(replies.len(), 4, "{replies:?}");
    let last: Value = serde_json::from_str(replies.last().expect("reply")).expect("json");
    assert_eq!(last["result"]["active"], Value::Bool(true));
    let file = roots.state.join("telemetry.jsonl");
    file.exists()
        .then(|| std::fs::read_to_string(file).expect("telemetry file"))
}

#[test]
fn stdin_eof_with_a_held_lease_writes_exactly_one_lease_end() {
    assert_eq!(
        telemetry_after_eof(true).as_deref(),
        Some("{\"kind\":\"lease_end\",\"reason\":\"released\"}\n")
    );
}

#[test]
fn stdin_eof_with_a_held_lease_writes_no_file_when_telemetry_is_off() {
    assert_eq!(telemetry_after_eof(false), None);
}

#[test]
fn a_non_utf8_line_answers_a_parse_error_and_the_loop_goes_on() {
    let backend = FakeBackend::from_json("{}").expect("empty scenario");
    let mut session = Session::new(Box::new(backend));
    let mut input = vec![0xff, 0xfe, b'\n'];
    input.extend_from_slice(br#"{"jsonrpc":"2.0","id":2,"method":"capabilities","params":{}}"#);
    input.push(b'\n');
    let mut output = Vec::new();
    serve(&mut session, io::Cursor::new(input), &mut output, || {})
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

/// A hang guard, far above what a step takes on a loaded machine.
const WITHIN: Duration = Duration::from_secs(20);

/// Says when it was asked, and never answers.
struct Stuck(Sender<()>);

impl Backend for Stuck {
    fn diagnose(&self) -> Option<Diagnosis> {
        self.0.send(()).expect("the test waits");
        loop {
            thread::park();
        }
    }
}

#[test]
fn a_call_that_never_ends_keeps_the_process_only_until_the_bound() {
    let (entered, stuck) = channel();
    let (asked, bound) = channel();
    let (clock, passed) = channel();
    let (ended, exit) = channel();
    let (input, mut host) = io::pipe().expect("stdin");
    thread::spawn(move || {
        let mut session = Session::new(Box::new(Stuck(entered)));
        serve(
            &mut session,
            io::BufReader::new(input),
            &mut io::sink(),
            move || {
                end_overdue(
                    |limit| {
                        asked.send(limit).expect("bound");
                        passed.recv_timeout(WITHIN).expect("the clock");
                    },
                    |code| ended.send(code).expect("exit"),
                );
            },
        )
    });
    writeln!(host, r#"{{"jsonrpc":"2.0","id":1,"method":"diagnose"}}"#).expect("request");
    stuck.recv_timeout(WITHIN).expect("the call runs");
    assert!(bound.try_recv().is_err(), "the host is there");
    drop(host);
    assert_eq!(bound.recv_timeout(WITHIN), Ok(OUTLIVES_HOST));
    assert!(exit.try_recv().is_err(), "it still has time");
    clock.send(()).expect("the clock runs");
    assert_eq!(exit.recv_timeout(WITHIN), Ok(1));
}
