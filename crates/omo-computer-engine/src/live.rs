//! The engine the hosted macOS legs drive (`script/qa/computer/probes/hosted-macos-engine-legs.ts`):
//! this binary's own stdio loop over the live backend, handed a consent view, which no engine reads
//! from its host yet. It is a test, so nothing that ships can be started this way.

use std::env;
use std::io::{self, BufReader};

use omo_computer_backend_macos::backend::open;
use omo_computer_core::paths;
use omo_computer_session::Session;
use serde_json::json;

use crate::stdio;

#[test]
#[ignore = "serves the hosted macOS legs on stdin and posts real input"]
fn serve_with_consent() {
    let is = |name: &str, value: &str| env::var(name).as_deref() == Ok(value);
    assert!(
        is("RUNNER_ENVIRONMENT", "github-hosted") || is("OMO_COMPUTER_QA_SESSION", "1"),
        "real input needs a hosted runner or a disposable QA session"
    );
    let roots = paths::resolve(|name| env::var(name).ok()).expect("state directory");
    let (backend, guard) = open();
    let backend = backend.with_host_consent(json!({ "stopHotkey": null }));
    let mut session = Session::for_roots(Box::new(backend), &roots);
    session.set_input_guard(Box::new(guard));
    stdio::serve(&mut session, BufReader::new(io::stdin()), &mut io::stdout()).expect("stdio");
}
