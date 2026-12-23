//! One engine session over one backend: `session.open`, `capabilities`, `session.close` and
//! the thinnest `click` and `typeText`. Both verbs reach the backend only through the mutate
//! funnel (`crate::mutate`); consent, receipts and settle policy are added there by later rows.

use std::path::Path;

use omo_computer_core::backend::{Backend, InputEvent, PermissionProbe, Refusal};
use omo_computer_core::capabilities::{Capabilities, InputMode, LegacyCapabilities};
use omo_computer_core::error::EngineCode;
use omo_computer_core::methods::Method;
use omo_computer_core::params::{
    Button, ClickParams, ReportMode, SessionOpenParams, TypeTextParams,
};
use omo_computer_core::params::{StopPathStartParams, StopPathStopParams};
use omo_computer_core::paths::Roots;
use omo_computer_core::requests::{read_click, read_session_open, read_type_text, V1Request, Verb};
use omo_computer_core::results::{
    CapabilitiesReply, ConsentFault, ExecReply, PermissionState, SessionOpened, StopPathStatus,
};
use omo_computer_core::session_state::Tristate;
use omo_computer_safety::{Call, Guard, HostAdditions, StopPolicy, TargetRef, Transport, VerbKind};

use crate::audit::gc::SweepTrigger;
use crate::frames::random_u64;
use crate::mutate::{key_event, route_for, Funnel, Mutation, Refused};

/// `stopReason` while no stop path is armed: `session.open` arms none (`stopPath.start` does).
pub const NO_GLOBAL_LISTENER: &str = "no-global-listener";

/// An exec call with no open session: the session's bare `Closed` row.
pub const NOT_OPEN: Refusal = Refusal::bare(EngineCode::Closed);

/// A click that names no point (a ref-aimed click needs the accessibility rows): the bare
/// `InvalidTarget` row.
pub const POINT_REQUIRED: Refusal = Refusal::bare(EngineCode::InvalidTarget);

pub(crate) struct Opened {
    pub(crate) toolkit_routes:
        omo_computer_core::settings::ExactKeyTable<omo_computer_core::settings::ToolkitClass>,
    pub(crate) key_priming: bool,
    pub(crate) cursor: Option<crate::presence::reports::Publisher>,
    /// `showCursor`: the user sees where the agent acts unless they turned it off.
    pub(crate) show_cursor: bool,
    pub(crate) preview_enabled: bool,
    pub(crate) report_mode: ReportMode,
    pub(crate) tag: u64,
    pub(crate) settings: crate::intervention::OpenSettings,
}

/// The session state of one engine process.
pub struct Session {
    pub(crate) backend: Box<dyn Backend>,
    pub(crate) guard: Guard,
    pub(crate) opened: Option<Opened>,
    pub(crate) funnel: Funnel,
    pub(crate) refs: crate::refs::RefRegistry,
    pub(crate) handles: crate::apps::Handles,
    pub(crate) frames: crate::frames::FrameStore,
    pub(crate) trace: crate::trace::Trace,
    /// The session-scoped display-awake hold (design row C22).
    pub(crate) display_awake: crate::intervention::SharedHold,
    pub(crate) settle: crate::settle::SettleState,
    /// Highest trusted eval action sequence consumed in this engine session.
    pub(crate) eval_click_high_water: u64,
    pub(crate) down: crate::intervention::Down,
}

impl Drop for Session {
    fn drop(&mut self) {
        if self.funnel.control.presence.is_shown() {
            self.close_control();
        }
        // Nobody is left to answer to; the failure is logged.
        let _ = self.release_holds();
    }
}

impl Session {
    /// A session whose stop latch lives in memory only.
    #[must_use]
    pub fn new(backend: Box<dyn Backend>) -> Self {
        Self::with_guard(backend, Guard::in_memory())
    }

    /// The engine's session: the stop marker under the per-uid STATE root of `roots`, the
    /// pre-input markers and the interaction lock under its RUNTIME root.
    #[must_use]
    pub fn for_roots(backend: Box<dyn Backend>, roots: &Roots) -> Self {
        Self::build(backend, Guard::for_roots(roots), Funnel::for_roots(roots))
    }

    /// An engine that can take no lock and reads only, and says `why`.
    #[must_use]
    pub fn read_only(backend: Box<dyn Backend>, state: &Path, why: ConsentFault) -> Self {
        let mut session = Self::with_guard(backend, Guard::for_state(state));
        session.set_consent_source(Box::new(why));
        session
    }

    #[must_use]
    pub fn with_guard(backend: Box<dyn Backend>, guard: Guard) -> Self {
        Self::build(backend, guard, Funnel::in_memory())
    }

    /// Opens (or re-opens) the session and answers its capabilities and a fresh resume token.
    ///
    /// # Errors
    /// `Suspended{reason}` while the stop latch is set (a marker at start included).
    pub fn open(&mut self, params: SessionOpenParams) -> Result<SessionOpened, Refusal> {
        let request = read_session_open(params);
        let policy = StopPolicy::read(Transport::Local, request.allow_host_relay_only_stop);
        if self.opened.is_some() {
            self.close_control();
        }
        self.release_holds()?;
        self.opened = None;
        self.handles = crate::apps::Handles::default();
        self.eval_click_high_water = 0;
        self.reset_cell();
        self.guard.open(policy, HostAdditions::default())?;
        self.opened = Some(Opened {
            toolkit_routes: request
                .config
                .as_ref()
                .and_then(|c| c.consent.toolkit_routes.clone())
                .unwrap_or_default(),
            key_priming: request
                .key_priming
                .or_else(|| request.config.as_ref()?.input.macos_key_priming)
                .unwrap_or(false),
            cursor: None,
            show_cursor: request.show_cursor != Some(false),
            preview_enabled: request.config.as_ref().and_then(|c| c.capture.preview) == Some(true),
            report_mode: request.report_mode,
            tag: random_u64(),
            settings: crate::intervention::OpenSettings::read(&request),
        });
        let resume_token = format!("{:016x}{:016x}", random_u64(), random_u64());
        // Row 21 (A-IS-62, R70ai): the open request's stop_hotkey is compared with the consent file's.
        let stop_hotkey = request
            .config
            .as_ref()
            .and_then(|config| config.stop.stop_hotkey.as_deref());
        self.open_control(&resume_token[..16], stop_hotkey)?;
        // The host's consent grants the hold; a session can only decline it.
        self.funnel.control.guard_policy = omo_computer_core::backend::input_guard::GuardPolicy {
            engine_tag: self.opened.as_ref().map(|opened| opened.tag),
            hold: self.consent().view().foreground_input_lock
                && request
                    .config
                    .as_ref()
                    .and_then(|config| config.consent.foreground_input_lock)
                    != Some(false),
        };
        self.register_cursor();
        self.funnel.sweep(SweepTrigger::Open);
        self.open_trace(request.trace, &resume_token[..16]);
        Ok(SessionOpened {
            capabilities: self.capabilities(),
            resume_token,
        })
    }

    /// `stopPath.start`: arms (or re-arms a parked) stop listener.
    pub fn stop_path_start(&mut self, params: StopPathStartParams) -> StopPathStatus {
        // Row 21 (A-IS-62 rev 5, R70aq): the wire entry is `stop_path_start_checked`; this form
        // keeps its callers' shape and answers the status either way.
        self.stop_path_start_checked(params)
            .unwrap_or_else(|_| self.stop_path_status())
    }

    /// `stopPath.start{chord?}` as the engine answers it: the configured chord is armed FIRST, as
    /// before, then a carried chord is compared through the one parser.
    ///
    /// # Errors
    /// Row 21 (A-IS-62 rev 5, R70aq): a carried chord that differs from the consent file's or does
    /// not parse: the call is refused, nothing is disarmed, and the hand reads tampered.
    pub fn stop_path_start_checked(
        &mut self,
        params: StopPathStartParams,
    ) -> Result<StopPathStatus, Refusal> {
        let StopPathStartParams { chord } = params;
        // R70as(3): an unreadable configured chord arms NOTHING and refuses.
        let armed = self
            .refuse_unreadable_chord()
            .map(|()| self.arm_configured_chord());
        // A press the replaced listener had heard latched the stop: its lease ends here.
        self.reconcile_stop();
        armed?;
        self.refuse_carried_chord(chord.as_deref(), "stopPath.start")?;
        Ok(self.stop_path_status())
    }

    /// `stopPath.stop{source}`: latches and commits the stop.
    pub fn stop_path_stop(&mut self, params: StopPathStopParams) -> StopPathStatus {
        self.stop_control(params.source.as_deref())
    }

    /// `stopPath.heartbeat` from the session's host.
    pub fn stop_path_heartbeat(&mut self) {
        self.guard.heartbeat();
        self.reconcile_stop();
    }

    /// `stopPath.status` as the engine answers it: a press that no call has met yet counts.
    pub fn stop_path_status_now(&mut self) -> StopPathStatus {
        self.reconcile_stop();
        self.stop_path_status()
    }

    #[must_use]
    pub fn stop_path_status(&self) -> StopPathStatus {
        self.guard.status()
    }

    /// The capabilities in the open session's report mode; with no session, the v1 shape.
    #[must_use]
    pub fn capabilities(&self) -> CapabilitiesReply {
        let capabilities = self.sampled_capabilities();
        match self.opened.as_ref().map(|opened| opened.report_mode) {
            Some(ReportMode::Object) => CapabilitiesReply::Object(Box::new(capabilities)),
            Some(ReportMode::Null) | None => CapabilitiesReply::Legacy(Box::new(
                legacy_capabilities(&capabilities, &self.backend.probe_permissions()),
            )),
        }
    }

    /// Closes the session whatever becomes of its held input.
    ///
    /// # Errors
    /// `InputFailed` when a key or button may still be down.
    pub fn close(&mut self) -> Result<(), Refusal> {
        self.handles = crate::apps::Handles::default();
        self.eval_click_high_water = 0;
        self.reset_cell();
        self.close_control();
        self.clear_cursor();
        let released = self.release_holds();
        if self.opened.take().is_some() {
            self.funnel.sweep(SweepTrigger::IdleExit);
            self.close_trace();
        }
        released
    }

    /// The point is in the coordinate space of the frame the call names (or the target's
    /// latest); the frame check runs in the funnel, and the point sent is the one the frame
    /// record maps it to.
    ///
    /// # Errors
    /// [`NOT_OPEN`], [`POINT_REQUIRED`], or the funnel's refusal.
    pub fn click(&mut self, params: ClickParams) -> Result<ExecReply, Refused> {
        let dispatched = serde_json::to_value(&params).unwrap_or_default();
        let request = read_click(params);
        let Verb::Click {
            at,
            button,
            count,
            modifiers,
            consume,
        } = request.verb
        else {
            unreachable!("read_click always reads a click");
        };
        let Some(at) = at else {
            return Err(self.missing_point(request.target.as_deref()));
        };
        let (key, point, check) = self.frame_for(
            request.target.as_deref(),
            request.frame_id.as_deref(),
            at,
            consume,
        );
        let call = Call {
            verb: VerbKind::Pointer,
            target: TargetRef::read(request.target.as_deref()),
            points: vec![point],
            chord: None,
            force: false,
        };
        let route = route_for(request.target.as_deref(), request.policy.delivery);
        let button = button.unwrap_or(Button::Left);
        let mut events = vec![InputEvent::PointerMove(point)];
        events.extend(modifiers.iter().map(|key| key_event(key, true)));
        for _ in 0..count.unwrap_or(1) {
            events.push(InputEvent::Button { button, down: true });
            events.push(InputEvent::Button {
                button,
                down: false,
            });
        }
        events.extend(modifiers.iter().rev().map(|key| key_event(key, false)));
        let mut mutation = Mutation::exec(Method::Click, call, events, route, &request.authority)
            .with_frame(request.frame_id.clone())
            .with_frame_check(check.0, check.1)
            .with_keys(modifiers);
        mutation.delivery = request.policy.delivery;
        self.traced(dispatched, &key, mutation)
    }

    /// # Errors
    /// A hover requires a valid frame and foreground admission.
    pub fn move_pointer(
        &mut self,
        params: omo_computer_core::params::MoveParams,
    ) -> Result<ExecReply, Refused> {
        let dispatched = serde_json::to_value(&params).unwrap_or_default();
        let request = omo_computer_core::requests::read_move(params);
        let Verb::Move { at } = request.verb else {
            unreachable!("read_move always reads a move")
        };
        let target = request.target.as_deref();
        let (key, point, check) = self.frame_for(target, request.frame_id.as_deref(), at, false);
        let call = Call {
            verb: VerbKind::Pointer,
            target: TargetRef::read(target),
            points: vec![point],
            chord: None,
            force: false,
        };
        let mut mutation = Mutation::exec(
            Method::Move,
            call,
            vec![InputEvent::PointerMove(point)],
            route_for(target, request.policy.delivery),
            &request.authority,
        )
        .with_frame(request.frame_id)
        .with_frame_check(check.0, check.1);
        mutation.delivery = request.policy.delivery;
        self.traced(dispatched, &key, mutation)
    }

    /// # Errors
    /// [`NOT_OPEN`] or the funnel's refusal.
    pub fn type_text(&mut self, params: TypeTextParams) -> Result<ExecReply, Refused> {
        let dispatched = serde_json::to_value(&params).unwrap_or_default();
        let V1Request::TypeText { target, text } = read_type_text(params) else {
            unreachable!("read_type_text always reads a typeText");
        };
        let call = Call {
            verb: VerbKind::Keyboard,
            target: TargetRef::read(Some(target.as_str())),
            points: Vec::new(),
            chord: None,
            force: false,
        };
        let route = route_for(Some(target.as_str()), None);
        self.traced(
            dispatched,
            &target,
            Mutation::typed(Method::TypeText, call, route, text),
        )
    }
}

const fn permission(state: PermissionState) -> &'static str {
    match state {
        PermissionState::Granted => "granted",
        PermissionState::Denied => "denied",
        PermissionState::Unknown => "unknown",
    }
}

const fn known_true(state: Tristate) -> bool {
    matches!(state, Tristate::Known(true))
}

/// The v1 record a null-mode session reads, projected from the object-mode capabilities.
#[must_use]
pub fn legacy_capabilities(caps: &Capabilities, probe: &PermissionProbe) -> LegacyCapabilities {
    LegacyCapabilities {
        backend: caps.backend.clone(),
        display_server: None,
        capture: caps.capture.available,
        input: caps.window_input.available,
        ax: caps.input_modes.contains(&InputMode::Ax),
        background_window_input: caps.background_window_input,
        cursor_overlay: false,
        delivery_modes: caps.delivery_modes.clone(),
        capture_permission: permission(probe.capture).to_owned(),
        input_permission: permission(probe.input).to_owned(),
        ax_permission: permission(probe.accessibility).to_owned(),
        display_count: caps.display_count,
        focus_guard: caps.background_window_input,
        stop_path: "none".to_owned(),
        stop_reason: Some(NO_GLOBAL_LISTENER.to_owned()),
        integrity_level: None,
        screen_locked: known_true(caps.session.screen_locked),
        display_asleep: Some(known_true(caps.session.display_asleep)),
    }
}

#[cfg(test)]
mod tests {
    use omo_computer_backend_fake::{FakeBackend, FakeScenario, RecordingSink, StopPathScript};
    use serde_json::json;

    use super::*;

    const ONE_WINDOW: &str = r#"{"windows":[{"id":"1","title":"t","app":"Notes","pid":4242,"x":0,"y":0,"width":100,"height":100,"focused":true,"elevated":null}]}"#;

    fn session(sink: &RecordingSink) -> Session {
        let scenario = FakeScenario::from_json(ONE_WINDOW).expect("scenario");
        let clock = omo_computer_backend_fake::FakeClock::default();
        let backend = FakeBackend::with_parts(scenario, clock, sink.clone());
        Session::new(Box::new(backend.with_stop_path(StopPathScript::Live)))
    }

    fn start(session: &mut Session) {
        session.stop_path_start(params(json!({})));
    }

    fn params<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> T {
        serde_json::from_value(value).expect("params parse")
    }

    #[test]
    fn exec_before_open_sends_nothing() {
        let sink = RecordingSink::default();
        let mut session = session(&sink);
        let result = session.type_text(params(json!({"target": "1", "text": "hi"})));
        assert_eq!(result, Err(NOT_OPEN.into()));
        assert!(sink.is_empty());
        assert!(NOT_OPEN.computer_code().is_ok() && POINT_REQUIRED.computer_code().is_ok());
    }

    #[test]
    fn null_mode_click_posts_and_replies_null() {
        let sink = RecordingSink::default();
        let mut session = session(&sink);
        session.open(params(json!({}))).expect("open");
        start(&mut session);
        session
            .capture_frame("1", true, None)
            .expect("a frame of 1");
        let reply = session.click(params(json!({"target": "1", "x": 3, "y": 4})));
        assert_eq!(reply, Ok(ExecReply(None)));
        assert_eq!(sink.len(), 3, "move, down, up: {:?}", sink.lines());
        assert!(sink
            .lines()
            .iter()
            .all(|line| line.contains("route=backgroundwindow")));
    }

    #[test]
    fn object_mode_reads_object_capabilities_and_close_ends_the_session() {
        let sink = RecordingSink::default();
        let mut session = session(&sink);
        let opened = session
            .open(params(json!({"reportMode": "object"})))
            .expect("open");
        assert!(matches!(opened.capabilities, CapabilitiesReply::Object(_)));
        assert_eq!(opened.resume_token.len(), 32);
        session.close().expect("nothing is down");
        assert!(matches!(
            session.capabilities(),
            CapabilitiesReply::Legacy(_)
        ));
        let after = session.type_text(params(json!({"target": "1", "text": "x"})));
        assert_eq!(after, Err(NOT_OPEN.into()));
    }
}
