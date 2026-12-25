//! The verbs that name their target exactly: `ax.setValue` and `ax.perform` on one element over
//! accessibility, and `press`, which sends keys to a window. None of them falls back to another.

use omo_computer_core::ax::AxHandle;
use omo_computer_core::backend::{InputEvent, Refusal, Semantic};
use omo_computer_core::error::EngineCode;
use omo_computer_core::methods::Method;
use omo_computer_core::params::{AxPerformParams, AxSetValueParams, PressParams};
use omo_computer_core::requests::{
    read_ax_perform, read_press, read_set_value, ExecRequest, V1Request, Verb,
};
use omo_computer_core::results::ExecReply;
use omo_computer_safety::protected::Chord;
use omo_computer_safety::{Call, TargetRef, VerbKind};
use serde_json::json;

use crate::mutate::{key_event, route_for, Mutation, Refused};
use crate::refs::Unresolved;
use crate::{Session, NOT_OPEN};

/// Not a chord of one key and its modifiers, or not a number of presses a hand would make.
const NO_SUCH_PRESS: Refusal = Refusal::bare(EngineCode::InvalidTarget);
const STALE: Refusal = Refusal::bare(EngineCode::StaleRef);

/// An element as it was found right before the call.
struct Element {
    window: String,
    handle: AxHandle,
    value: Option<String>,
}

/// The events of `presses` strokes of `chord`.
fn strokes(chord: &Chord, presses: u8) -> Vec<InputEvent> {
    let keys = chord.keys();
    let down = keys.iter().map(|key| key_event(key, true));
    let up = keys.iter().rev().map(|key| key_event(key, false));
    let stroke: Vec<InputEvent> = down.chain(up).collect();
    std::iter::repeat_n(stroke, presses.into())
        .flatten()
        .collect()
}

impl Session {
    /// # Errors
    /// [`NOT_OPEN`], the ref's resolution refusal or the funnel's, with nothing sent;
    /// `AxUnconfirmed` when the action went out unanswered.
    pub fn perform_action(&mut self, params: AxPerformParams) -> Result<ExecReply, Refused> {
        let dispatched = serde_json::to_value(&params).unwrap_or_default();
        let V1Request::AxPerform { reference, action } = read_ax_perform(params) else {
            unreachable!("read_ax_perform always reads an ax.perform");
        };
        let element = self.element(&reference)?;
        let mutation = Mutation::performing(&element.window, element.handle, Semantic(action));
        self.traced(dispatched, &element.window, mutation)
    }

    /// Sets the element's value; the report says what the element shows afterwards.
    ///
    /// # Errors
    /// As [`Self::perform_action`], except that an unanswered write is a report too.
    pub fn set_value(&mut self, params: AxSetValueParams) -> Result<ExecReply, Refused> {
        let dispatched = serde_json::to_value(&params).unwrap_or_default();
        let ExecRequest {
            verb: Verb::SetValue { value },
            reference: Some(reference),
            authority,
            ..
        } = read_set_value(params)
        else {
            unreachable!("read_set_value always reads a value and its ref");
        };
        let element = self.element(&reference)?;
        let mutation = Mutation::setting(
            &element.window,
            (element.handle, &reference),
            (&value, element.value),
            &authority,
        );
        self.traced(dispatched, &element.window, mutation)
    }

    /// Presses a chord in the target window, or in whatever holds the focus without one.
    ///
    /// # Errors
    /// `InvalidTarget` for what is no chord, or the funnel's refusal.
    pub fn press_key(&mut self, params: PressParams) -> Result<ExecReply, Refused> {
        let dispatched = serde_json::to_value(&params).unwrap_or_default();
        let request = read_press(params);
        let Verb::Press { chord, repeat } = &request.verb else {
            unreachable!("read_press always reads a press");
        };
        self.opened.as_ref().ok_or(NOT_OPEN)?;
        let target = request.target.as_deref();
        let presses = u8::try_from(repeat.unwrap_or(1)).ok().filter(|n| *n > 0);
        // A key goes to the focus of its window, so a ref cannot aim it.
        let parsed = Chord::parse(chord).filter(|_| request.reference.is_none());
        let (Some(chord), Some(presses)) = (parsed, presses) else {
            return Err(self.refused_unsent(target, NO_SUCH_PRESS.into()));
        };
        let call = Call {
            verb: VerbKind::Keyboard,
            target: TargetRef::read(target),
            points: Vec::new(),
            chord: Some(chord.canonical()),
            force: request.policy.force,
        };
        let mut mutation = Mutation::exec(
            Method::Press,
            call,
            strokes(&chord, presses),
            route_for(target, request.policy.delivery),
            &request.authority,
        )
        .with_keys(chord.keys().into_iter().map(str::to_owned).collect());
        mutation.delivery = request.policy.delivery;
        self.traced(dispatched, target.unwrap_or("desktop"), mutation)
    }

    fn element(&mut self, reference: &str) -> Result<Element, Refused> {
        let object_mode = self.object_mode()?;
        let window = self.refs.locate(reference, object_mode).ok();
        let window = window.map(|(window, _, _)| window);
        let found = match self.backend.ax_reader() {
            Some(reader) => self.refs.resolve(reference, object_mode, reader),
            None => Err(crate::observe::NO_READER.into()),
        };
        let found = found.and_then(|found| match found.live.handle {
            Some(handle) => Ok(Element {
                window: found.window,
                handle,
                value: found.live.value.filter(|_| !found.live.secure),
            }),
            None => Err(STALE.into()),
        });
        found.map_err(
            |Unresolved {
                 refusal,
                 candidates,
             }| {
                let mut refused = Refused::from(refusal);
                if !candidates.is_empty() {
                    refused.detail = Some(Box::new(json!({ "candidates": candidates })));
                }
                self.refused_unsent(window.as_deref(), refused)
            },
        )
    }
}
