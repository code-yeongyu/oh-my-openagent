//! One mutating call as the funnel takes it, and its builders.

use omo_computer_core::ax::AxHandle;
use omo_computer_core::backend::{InputEvent, Refusal, Route, Semantic};
use omo_computer_core::frame::FrameRefusal;
use omo_computer_core::listing::AppInfo;
use omo_computer_core::methods::Method;
use omo_computer_core::requests::CallAuthority;
use omo_computer_safety::{Call, TargetRef, VerbKind};

use super::act::Act;

/// A call that names its whole target: no point, no key.
#[must_use]
pub(crate) fn aimed(target: TargetRef<'_>) -> Call<'_> {
    Call {
        verb: VerbKind::Keyboard,
        target,
        points: Vec::new(),
        chord: None,
        force: false,
    }
}

/// One mutating call as the funnel takes it.
pub struct Mutation<'a> {
    pub method: Method,
    pub call: Call<'a>,
    pub events: Vec<InputEvent>,
    /// The route the call's input takes, or the route refusal decided at the call site (a
    /// background call that names no window): the funnel refuses it at stage "Route", after
    /// `NOT_OPEN` and with its audit line, before anything is planned or sent (review M1 of #13788).
    pub route: Result<Route, Refusal>,
    pub(crate) delivery: Option<omo_computer_core::params::Delivery>,
    pub call_id: Option<String>,
    pub run_generation: Option<u64>,
    pub frame_id: Option<String>,
    /// Typed text: the marker and the audit keep its length (and digest outside a secure focus).
    pub text: Option<String>,
    pub keys: Vec<String>,
    /// The frame check's verdict on the call's coordinates: refused after the safety gate,
    /// before anything is sent.
    pub frame_refusal: Option<FrameRefusal>,
    /// `consume:true`: the `(target, frameId)` a delivery consumes.
    pub consume: Option<(String, String)>,
    /// What the call does in place of input.
    pub(super) act: Option<Act<'a>>,
}

impl<'a> Mutation<'a> {
    /// An exec request's call, bound to its `callId` and `runGeneration`.
    #[must_use]
    pub fn exec(
        method: Method,
        call: Call<'a>,
        events: Vec<InputEvent>,
        route: Result<Route, Refusal>,
        authority: &CallAuthority,
    ) -> Self {
        Self {
            method,
            call,
            events,
            route,
            delivery: None,
            call_id: authority.call_id.clone(),
            run_generation: authority.run_generation,
            frame_id: None,
            text: None,
            keys: Vec::new(),
            frame_refusal: None,
            consume: None,
            act: None,
        }
    }

    /// A v1 text call: no `callId` on the wire, so the funnel mints one.
    #[must_use]
    pub fn typed(
        method: Method,
        call: Call<'a>,
        route: Result<Route, Refusal>,
        text: String,
    ) -> Self {
        Self {
            method,
            call,
            events: vec![InputEvent::Text(text.clone())],
            route,
            delivery: None,
            call_id: None,
            run_generation: None,
            frame_id: None,
            text: Some(text),
            keys: Vec::new(),
            frame_refusal: None,
            consume: None,
            act: None,
        }
    }

    /// Opening `app` without activating it.
    #[must_use]
    pub(crate) fn opening(call: Call<'a>, app: &'a AppInfo, authority: &CallAuthority) -> Self {
        Self {
            act: Some(Act::Open(app)),
            ..Self::exec(Method::AppsOpen, call, Vec::new(), Ok(Route::Ax), authority)
        }
    }

    /// An accessibility write in `window`. The route table decides whether it may go out.
    fn writing(window: &'a str, method: Method, act: Act<'a>, authority: &CallAuthority) -> Self {
        let call = aimed(TargetRef::Window(window));
        let route = super::route_for(Some(window), None);
        Self {
            act: Some(act),
            ..Self::exec(method, call, Vec::new(), route, authority)
        }
    }

    /// `action` on the element behind `handle`. The method carries no call id on the wire, so the
    /// funnel mints one.
    #[must_use]
    pub(crate) fn performing(window: &'a str, handle: AxHandle, action: Semantic) -> Self {
        let act = Act::Perform { handle, action };
        Self::writing(window, Method::AxPerform, act, &CallAuthority::default())
    }

    /// `value` on the element behind `handle`, which showed `baseline` when it was found.
    #[must_use]
    pub(crate) fn setting(
        window: &'a str,
        (handle, reference): (AxHandle, &'a str),
        (value, baseline): (&'a str, Option<String>),
        authority: &CallAuthority,
    ) -> Self {
        let act = Act::SetValue {
            handle,
            reference,
            value,
            baseline,
        };
        Self {
            text: Some(value.to_owned()),
            ..Self::writing(window, Method::AxSetValue, act, authority)
        }
    }

    #[must_use]
    pub fn with_frame(mut self, frame_id: Option<String>) -> Self {
        self.frame_id = frame_id;
        self
    }

    #[must_use]
    pub fn with_frame_check(
        mut self,
        refusal: Option<FrameRefusal>,
        consume: Option<(String, String)>,
    ) -> Self {
        self.frame_refusal = refusal;
        self.consume = consume;
        self
    }

    #[must_use]
    pub fn with_keys(mut self, keys: Vec<String>) -> Self {
        self.keys = keys;
        self
    }
}
