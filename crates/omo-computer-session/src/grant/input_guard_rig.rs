//! A host input guard over the fake's input tap: the shipped policy judges every event of the
//! fake timeline, and only what passes reaches the fake desktop.
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use omo_computer_backend_fake::{
    fixtures_dir, FakeBackend, FakeClock, FakeInputTap, FakeScenario, RecordingSink,
    StopPathScript, TapKind,
};
use omo_computer_core::backend::cancel::Cancel;
use omo_computer_core::backend::input_guard::{
    GuardInput, GuardPolicy, GuardSignal, GuardVerdict, InputGuard, InputKind,
};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use serde_json::{json, Value};

use super::session_tests::{params, scenario};
use crate::presence::LeaseEnd;
use crate::Session;

pub(super) const STOPPED: Option<(&str, Option<&str>)> =
    Some(("ControlRequired", Some("user_stopped")));

pub(super) const CANCELLED: Option<(&str, Option<&str>)> = Some(("Cancelled", None));

/// The approval is gone, and only a new one lets a foreground call through.
pub(super) const NEEDS_GRANT: Option<(&str, Option<&str>)> = Some(("ControlRequired", None));

/// A host guard over the fake's tap.
pub(super) struct TapGuard {
    pub(super) tap: FakeInputTap,
    pub(super) policy: Option<GuardPolicy>,
    pub(super) lost: Arc<AtomicBool>,
    pub(super) clock: FakeClock,
    pub(super) disarmed_ms: Arc<AtomicU64>,
    pub(super) cancels: Option<CancelOn>,
}

/// The host cancels the running call at the first poll that finds this true.
pub(super) struct CancelOn {
    pub(super) handle: Cancel,
    pub(super) when: Box<dyn FnMut(u64) -> bool + Send>,
}

impl TapGuard {
    fn pass_all(&mut self) {
        while let Some(input) = self.tap.next_due() {
            self.tap.forward(input);
        }
    }
}

impl InputGuard for TapGuard {
    fn arm(&mut self, policy: GuardPolicy) -> BackendResult<()> {
        self.pass_all();
        self.policy = Some(policy);
        Ok(())
    }

    fn poll(&mut self) -> BackendResult<Option<GuardSignal>> {
        let now = self.clock.now_ms();
        if let Some(due) = self.cancels.take_if(|cancel| (cancel.when)(now)) {
            due.handle.request();
        }
        if self.lost.load(Ordering::SeqCst) {
            return Err(Refusal::new(
                EngineCode::StopPathUnavailable,
                Reason::NoListener,
            ));
        }
        let policy = self.policy.expect("polled only while armed");
        while let Some(input) = self.tap.next_due() {
            let kind = match input.kind {
                TapKind::Escape => InputKind::Escape,
                TapKind::Key | TapKind::Pointer => InputKind::Other,
            };
            match policy.judge(GuardInput {
                kind,
                tag: input.tag,
            }) {
                GuardVerdict::Pass => self.tap.forward(input),
                GuardVerdict::Discard => {}
                GuardVerdict::End(signal) => return Ok(Some(signal)),
            }
        }
        Ok(None)
    }

    fn disarm(&mut self) -> Option<GuardSignal> {
        self.disarmed_ms
            .store(self.clock.now_ms(), Ordering::SeqCst);
        let policy = self.policy.take()?;
        let mut signal = None;
        while let Some(input) = self.tap.next_due() {
            let kind = match input.kind {
                TapKind::Escape => InputKind::Escape,
                TapKind::Key | TapKind::Pointer => InputKind::Other,
            };
            match policy.judge(GuardInput {
                kind,
                tag: input.tag,
            }) {
                GuardVerdict::Pass => self.tap.forward(input),
                GuardVerdict::Discard => {}
                GuardVerdict::End(GuardSignal::Escape) => signal = Some(GuardSignal::Escape),
                GuardVerdict::End(GuardSignal::Human) => {
                    signal = signal.or(Some(GuardSignal::Human));
                }
            }
        }
        signal
    }
}

pub(super) struct Rig {
    pub(super) s: Session,
    pub(super) fake: FakeBackend,
    pub(super) sink: RecordingSink,
    pub(super) lost: Arc<AtomicBool>,
    pub(super) disarmed_ms: Arc<AtomicU64>,
}

impl Rig {
    pub(super) fn new(script: FakeScenario, open: Value) -> Self {
        Self::build(script, open, None, Session::new)
    }

    /// `when` is asked at every poll with the fake clock's time.
    pub(super) fn cancelled_when(
        extra: &Value,
        when: impl FnMut(u64) -> bool + Send + 'static,
    ) -> Self {
        let open = json!({"reportMode":"object"});
        Self::build(scenario(extra), open, Some(Box::new(when)), Session::new)
    }

    pub(super) fn build(
        script: FakeScenario,
        open: Value,
        cancels: Option<Box<dyn FnMut(u64) -> bool + Send>>,
        session: impl FnOnce(Box<dyn omo_computer_core::backend::Backend>) -> Session,
    ) -> Self {
        let sink = RecordingSink::default();
        let backend = FakeBackend::with_parts(script, FakeClock::default(), sink.clone())
            .with_stop_path(StopPathScript::Live);
        let fake = backend.handle();
        let lost = Arc::new(AtomicBool::new(false));
        let disarmed_ms = Arc::new(AtomicU64::new(0));
        let mut s = session(Box::new(backend));
        let guard = TapGuard {
            tap: fake.input_tap(),
            policy: None,
            lost: Arc::clone(&lost),
            clock: fake.clock(),
            disarmed_ms: Arc::clone(&disarmed_ms),
            cancels: cancels.map(|when| CancelOn {
                handle: s.cancel_handle(),
                when,
            }),
        };
        s.set_input_guard(Box::new(guard));
        s.open(params(open)).expect("open");
        s.stop_path_start(params(json!({})));
        s.control_grant(params(json!({"reason":"visit"})));
        Self {
            s,
            fake,
            sink,
            lost,
            disarmed_ms,
        }
    }

    pub(super) fn fixture(name: &str) -> Self {
        let path = fixtures_dir().join(format!("v3-lease-guard-{name}.json"));
        Self::new(
            FakeScenario::load(&path).expect("fixture"),
            json!({"reportMode":"object"}),
        )
    }

    pub(super) fn scripted(mut extra: Value) -> Self {
        extra["foreground"] = json!({"spaces":{"1":"A"},"window_spaces":{"1":"A","2":"B"}});
        Self::new(scenario(&extra), json!({"reportMode":"object"}))
    }

    /// Sleeps exactly as the engine loop does, until the lease ends or `until_ms`.
    pub(super) fn idle_until(&mut self, until_ms: u64) {
        while let Some(wait) = self.s.expire_idle_lease() {
            let now = self.fake.clock().now_ms();
            if now >= until_ms {
                return;
            }
            let wait = u64::try_from(wait.as_millis()).expect("ms");
            self.fake.clock().advance(wait.min(until_ms - now));
        }
    }

    pub(super) fn count(&self, prefix: &str) -> usize {
        self.sink
            .lines()
            .iter()
            .filter(|line| line.starts_with(prefix))
            .count()
    }

    pub(super) fn ended(&mut self) -> Option<LeaseEnd> {
        self.s.funnel.control.presence.take_ended()
    }

    /// A refused call blocks the rest of its cell; the next cell starts clean.
    pub(super) fn next_cell(mut self, scope: &str) -> Self {
        self.s = self.s.with_binding(crate::Binding {
            scope: scope.into(),
            ..crate::Binding::default()
        });
        self
    }
}

/// Two windows on two Spaces, the user on the first.
pub(super) fn spaces(mut extra: Value) -> Value {
    extra["cursor"] = json!({"x":10,"y":10});
    extra["foreground"]["spaces"] = json!({"1":"A"});
    extra["foreground"]["window_spaces"] = json!({"1":"A","2":"B"});
    extra
}
