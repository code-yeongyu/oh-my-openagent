//! Only the renderer can report a drawn frame. Neither an intent nor a planned
//! point proves that the cursor appeared on screen.

use std::collections::VecDeque;
use std::sync::Mutex;

use omo_computer_core::params::CursorTraceParams;
use omo_computer_core::results::{CursorTrace, CursorTraceFrame};

use super::reports::CursorReports;
use crate::{Refused, Session, NOT_OPEN};

const LIMIT: usize = 2_000;

#[derive(Default)]
pub(super) struct Drawn(Mutex<History>);

#[derive(Default)]
struct History {
    frames: VecDeque<CursorTraceFrame>,
    dropped: u64,
}

impl CursorReports {
    /// Record a frame after drawing it, on the renderer's monotonic clock.
    /// A retained reader cannot write into a later generation.
    pub fn record_drawn(&self, frame: CursorTraceFrame) {
        let Some(drawn) = self.drawn.upgrade() else {
            return;
        };
        let mut history = drawn
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !frame.x.is_finite()
            || !frame.y.is_finite()
            || history
                .frames
                .back()
                .is_some_and(|last| last.t_ms > frame.t_ms)
        {
            history.dropped = history.dropped.saturating_add(1);
            return;
        }
        if history.frames.len() == LIMIT {
            history.frames.pop_front();
            history.dropped = history.dropped.saturating_add(1);
        }
        history.frames.push_back(frame);
    }
}

impl Session {
    /// `since` is the last timestamp the host saw. Reading never drains the feed.
    pub(crate) fn cursor_trace(&self, params: CursorTraceParams) -> Result<CursorTrace, Refused> {
        if params.session != self.funnel.control.token.holder().session_id {
            return Err(NOT_OPEN.into());
        }
        let cursor = self
            .opened
            .as_ref()
            .and_then(|open| open.cursor.as_ref())
            .ok_or(NOT_OPEN)?;
        let history = cursor
            .drawn
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(CursorTrace {
            frames: history
                .frames
                .iter()
                .filter(|frame| params.since.is_none_or(|since| frame.t_ms > since))
                .cloned()
                .collect(),
            dropped: history.dropped,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omo_computer_backend_fake::FakeBackend;
    use omo_computer_core::methods::Method;
    use omo_computer_core::results::CursorTraceAction;
    use serde_json::json;

    #[test]
    fn host_reads_only_drawn_frames_of_the_named_generation() {
        let mut session = Session::new(Box::new(FakeBackend::from_json("{}").unwrap()));
        let open = |s: &mut Session| {
            s.open(serde_json::from_value(json!({})).unwrap())
                .unwrap()
                .resume_token[..16]
                .to_owned()
        };
        let id = open(&mut session);
        let method = Method::PresenceCursorTrace;
        let reports = session.cursor_reports().unwrap();
        let frame = |t_ms| CursorTraceFrame {
            t_ms,
            x: 1.5,
            y: -2.0,
            display: "left".to_owned(),
            action: CursorTraceAction::Click,
        };
        let read = |s: &mut Session, params| s.host_call(method, params).expect("host method");
        let request = json!({"session":id});
        let empty = json!({"frames":[], "dropped":0});
        assert_eq!(read(&mut session, request.clone()).unwrap(), empty);
        for t in 0..=2_000 {
            reports.record_drawn(frame(t));
        }
        let all = read(&mut session, request.clone()).unwrap();
        assert_eq!(all["frames"].as_array().unwrap().len(), LIMIT);
        assert_eq!(all["frames"][0], json!(frame(1)));
        assert_eq!(
            read(&mut session, json!({"session":id,"since":1998})).unwrap(),
            json!({"frames":[frame(1999),frame(2000)],"dropped":1})
        );
        assert!(read(&mut session, json!({"session":"other"})).is_err());
        assert!(read(&mut session, json!({"session":id,"since":-1})).is_err());
        session.close().expect("nothing is down");
        assert!(read(&mut session, request.clone()).is_err());
        let next = open(&mut session);
        reports.record_drawn(frame(2001));
        assert!(read(&mut session, request).is_err());
        assert_eq!(read(&mut session, json!({"session":next})).unwrap(), empty);
    }
}
