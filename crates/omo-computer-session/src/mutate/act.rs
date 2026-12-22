//! The effects that are no input event: opening an app, and the accessibility writes on an element.
//! Each is one unit, done or refused, and none of them stands in for another or for a key.

use omo_computer_core::ax::AxHandle;
use omo_computer_core::backend::launcher::LAUNCH_NEEDS_USER;
use omo_computer_core::backend::{Refusal, Semantic};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::AppInfo;

use crate::intervention::{Outcome, Stop};
use crate::Session;

const NO_ACTOR: Refusal = Refusal::new(EngineCode::AxUnsupported, Reason::PerformUnsupported);

pub(super) enum Act<'a> {
    /// Opens the app in the background.
    Open(&'a AppInfo),
    Perform {
        handle: AxHandle,
        action: Semantic,
    },
    SetValue {
        handle: AxHandle,
        reference: &'a str,
        value: &'a str,
        /// What the element showed when it was resolved.
        baseline: Option<String>,
    },
}

impl Session {
    /// A backend that only saw that the call is over leaves it to the session to say why: the user's
    /// stop outranks the host's cancel.
    fn stopped_act(&mut self, refusal: Refusal) -> Stop {
        let latched = (refusal.code == EngineCode::Cancelled).then(|| self.latched(false));
        match latched.flatten() {
            Some(stop @ Stop::Refused(_)) => stop,
            Some(Stop::Intervened | Stop::Cancelled | Stop::Exited(_)) | None => {
                Stop::Refused(refusal)
            }
        }
    }

    pub(super) fn act(&mut self, act: &Act<'_>) -> Outcome {
        let done = match act {
            Act::Open(app) => self
                .backend
                .launcher()
                .ok_or(LAUNCH_NEEDS_USER)
                .and_then(|launcher| launcher.open(app)),
            Act::Perform { handle, action } => self
                .backend
                .ax_actor()
                .ok_or(NO_ACTOR)
                .and_then(|actor| actor.perform(*handle, action).map(drop)),
            Act::SetValue { handle, value, .. } => self
                .backend
                .ax_actor()
                .ok_or(NO_ACTOR)
                .and_then(|actor| actor.set_value(*handle, value).map(drop)),
        };
        Outcome {
            count: u32::from(done.is_ok()),
            of: 1,
            stop: done.err().map(|refusal| self.stopped_act(refusal)),
            // None of these holds a key or a button.
            still_down: false,
        }
    }
}
