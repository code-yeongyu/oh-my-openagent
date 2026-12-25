//! The call the loop is running, shared with the reader that owns stdin: the loop is busy with the
//! call, so only the reader can take a `$/cancel` for it.

use std::sync::{Mutex, MutexGuard, PoisonError};

use omo_computer_core::backend::cancel::Cancel;
use omo_computer_core::methods::Method;
use omo_computer_core::params::{CancelParams, RequestId};
use serde::Deserialize;

/// What the reader has to know of a line. The loop parses the rest.
#[derive(Debug, PartialEq, Eq)]
pub enum Head {
    /// A cancel of the call with this ID. It has no reply.
    Cancel(RequestId),
    /// Everything else, with its ID when it has a usable one.
    Line(Option<RequestId>),
}

#[derive(Deserialize)]
struct Envelope {
    #[serde(default)]
    id: Option<RequestId>,
    #[serde(default)]
    method: Option<String>,
}

#[derive(Deserialize)]
struct CancelLine {
    params: CancelParams,
}

/// A line that is no request reads as one without an ID; the loop answers what is wrong with it.
pub fn head(line: &[u8]) -> Head {
    let Ok(Envelope { id, method }) = serde_json::from_slice(line) else {
        return Head::Line(None);
    };
    let is_cancel = method.as_deref().and_then(Method::from_name) == Some(Method::Cancel);
    if is_cancel && id.is_none() {
        if let Ok(CancelLine { params }) = serde_json::from_slice(line) {
            return Head::Cancel(params.id);
        }
    }
    Head::Line(id)
}

#[derive(Debug, Default)]
struct Call {
    is_running: bool,
    id: Option<RequestId>,
    is_host_gone: bool,
}

#[derive(Debug)]
pub struct Running {
    call: Mutex<Call>,
    cancel: Cancel,
}

impl Running {
    /// `cancel` is the session's own handle.
    pub fn new(cancel: Cancel) -> Self {
        Self {
            call: Mutex::default(),
            cancel,
        }
    }

    fn call(&self) -> MutexGuard<'_, Call> {
        self.call.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Answers whether there is still a host to run the call for.
    pub fn begin(&self, id: Option<RequestId>) -> bool {
        let mut call = self.call();
        call.is_running = true;
        call.id = id;
        !call.is_host_gone
    }

    /// From here on a cancel of the call is too late: its reply is made.
    pub fn end(&self) {
        let mut call = self.call();
        call.is_running = false;
        call.id = None;
    }

    /// The input ended: cancels whatever runs. A call that begins later hears it from [`Self::begin`].
    pub fn host_gone(&self) {
        let mut call = self.call();
        call.is_host_gone = true;
        if call.is_running {
            self.cancel.request();
        }
    }

    /// Cancels the running call when it is `id`. An ID that ran before, or never, cancels nothing.
    pub fn cancel(&self, id: &RequestId) {
        // Requested under the lock, so it cannot reach the call after this one.
        let call = self.call();
        if call.id.as_ref() == Some(id) {
            self.cancel.request();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn number(id: i64) -> RequestId {
        RequestId::Number(id)
    }

    #[test]
    fn only_a_cancel_of_the_running_call_reaches_it() {
        let cancel = Cancel::default();
        let running = Running::new(cancel.clone());
        running.cancel(&number(1));
        running.begin(Some(number(2)));
        running.cancel(&number(1));
        assert!(!cancel.is_requested(), "an earlier call's");
        running.end();
        running.cancel(&number(2));
        assert!(!cancel.is_requested(), "too late");
        running.begin(Some(RequestId::Text("a".to_owned())));
        running.cancel(&RequestId::Text("a".to_owned()));
        assert!(cancel.is_requested());
    }

    #[test]
    fn a_host_that_is_gone_cancels_what_runs_and_gets_no_further_call() {
        let cancel = Cancel::default();
        let running = Running::new(cancel.clone());
        assert!(running.begin(None));
        running.host_gone();
        assert!(cancel.is_requested(), "a line without an ID runs too");
        cancel.clear();
        running.end();
        assert!(!running.begin(Some(number(1))));
        let idle = Running::new(cancel.clone());
        idle.host_gone();
        assert!(!cancel.is_requested(), "nothing ran");
    }

    #[test]
    fn the_reader_tells_a_cancel_from_every_other_line() {
        let rows: [(&str, Head); 5] = [
            (
                r#"{"jsonrpc":"2.0","method":"$/cancel","params":{"id":7}}"#,
                Head::Cancel(number(7)),
            ),
            (
                r#"{"jsonrpc":"2.0","id":8,"method":"typeText","params":{"text":"$/cancel"}}"#,
                Head::Line(Some(number(8))),
            ),
            (
                r#"{"jsonrpc":"2.0","id":9,"method":"$/cancel","params":{"id":7}}"#,
                Head::Line(Some(number(9))),
            ),
            (
                r#"{"jsonrpc":"2.0","method":"$/cancel","params":{}}"#,
                Head::Line(None),
            ),
            ("nonsense", Head::Line(None)),
        ];
        for (line, expected) in rows {
            assert_eq!(head(line.as_bytes()), expected, "{line}");
        }
    }
}
