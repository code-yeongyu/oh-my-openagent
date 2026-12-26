//! The watched send: every event in order through the one side-effect sink, a text as one
//! interruptible stroke counted in Unicode scalars, and between units the mid-send watch
//! (physical input in the target under policy `pause`) and the target's liveness. Nothing is
//! sent after the unit at which either fires, and nothing is ever re-sent.

use omo_computer_core::backend::{Backend, InputEvent, Refusal, Route, TaggedInput};
use omo_computer_core::error::EngineCode;
use omo_computer_core::intervention::{scalars, TargetLiveness};
use omo_computer_core::report::Disposition;

use super::pressed::Pressed;
use super::{Down, MidSend};
use crate::grant::{CANCELLED, WITHDRAWN};
use crate::liveness::{exited, WINDOW_NOT_FOUND};
use crate::Session;

/// Why a send stopped before its last unit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stop {
    Refused(Refusal),
    Intervened,
    /// The host cancelled the call.
    Cancelled,
    Exited(TargetLiveness),
}

/// `count` of `of` units went out; `stop` says why the rest did not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    pub count: u32,
    pub of: u32,
    pub stop: Option<Stop>,
    /// The send stopped and what it had pressed may still be down.
    pub still_down: bool,
}

/// The units of `delivered{count, of}`: one per event, the scalars of a text.
#[must_use]
pub fn units(events: &[InputEvent]) -> u32 {
    events
        .iter()
        .map(|event| match event {
            InputEvent::Text(text) => scalars(text),
            InputEvent::PointerMove(_)
            | InputEvent::Button { .. }
            | InputEvent::Key { .. }
            | InputEvent::Scroll { .. } => 1,
        })
        .fold(0, u32::saturating_add)
}

fn boundary_stop(
    backend: &dyn Backend,
    watch: Option<MidSend>,
    window: Option<&str>,
) -> Option<Stop> {
    if let Some(liveness) = exited(backend, window) {
        return Some(Stop::Exited(liveness));
    }
    watch
        .is_some_and(|watch| watch.intervened(backend))
        .then_some(Stop::Intervened)
}

/// How a send that stopped after its first unit is answered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ended {
    pub refusal: Refusal,
    pub disposition: Disposition,
    /// The disposition put on the wire; `None` leaves the code's own row to say it.
    pub interrupted: Option<Disposition>,
    pub target: Option<TargetLiveness>,
}

impl Ended {
    #[must_use]
    pub fn of(stop: Stop, count: u32) -> Self {
        match stop {
            Stop::Refused(refusal) => Self {
                refusal,
                disposition: Disposition::UNCERTAIN_UNSAFE,
                interrupted: Some(Disposition::UNCERTAIN_UNSAFE),
                target: None,
            },
            Stop::Intervened => Self {
                refusal: Refusal::bare(EngineCode::UserIntervened),
                disposition: if count == 0 {
                    Disposition::NOT_DELIVERED_AFTER_USER
                } else {
                    Disposition::DELIVERED_UNVERIFIED
                },
                interrupted: None,
                target: None,
            },
            Stop::Cancelled => {
                let disposition = if count == 0 {
                    Disposition::NOT_DELIVERED_SAFE
                } else {
                    Disposition::DELIVERED_UNVERIFIED
                };
                Self {
                    refusal: CANCELLED,
                    disposition,
                    interrupted: Some(disposition),
                    target: None,
                }
            }
            Stop::Exited(target) => Self {
                refusal: WINDOW_NOT_FOUND,
                disposition: Disposition::UNCERTAIN_UNSAFE,
                interrupted: Some(Disposition::UNCERTAIN_UNSAFE),
                target: Some(target),
            },
        }
    }
}

impl Session {
    /// A stop is never held (R53): the listener is polled between units, and a set latch ends
    /// the stroke there with the latch's own `Suspended{reason}`. A lease that the input guard or a
    /// withdrawn consent wants ended ends the stroke too: the rest would land in the restored desktop.
    /// That lease itself ends in [`Self::stopped`], once the stroke has let go.
    /// A stop path that is known to hear nobody any more ends the stroke last, so whatever the user or
    /// the host said before that is the answer.
    pub(crate) fn latched(&mut self, foreground: bool) -> Option<Stop> {
        let backend = &mut self.backend;
        let mut holds = backend.holds();
        self.guard
            .observe(&mut || backend.stop_listener(), holds.as_mut());
        if let Some(reason) = self.guard.latch() {
            return Some(Stop::Refused(reason.refusal()));
        }
        let control = &mut self.funnel.control;
        if control.is_consent_withdrawn(&mut self.guard, self.backend.as_mut()) {
            return Some(Stop::Refused(WITHDRAWN));
        }
        control.observe_guard();
        let Some(refusal) = control.guard_refusal(foreground) else {
            if self.follow_consent() {
                return Some(Stop::Refused(WITHDRAWN));
            }
            self.funnel.control.poll_guard(self.backend.as_mut());
            return self.guard.running_refusal().map(Stop::Refused);
        };
        Some(match refusal.code {
            EngineCode::UserIntervened => Stop::Intervened,
            EngineCode::Cancelled => Stop::Cancelled,
            _ => Stop::Refused(refusal),
        })
    }

    pub(crate) fn send_watched(
        &mut self,
        events: Vec<InputEvent>,
        route: Route,
        tag: u64,
        watch: Option<MidSend>,
        window: Option<&str>,
    ) -> Outcome {
        let of = units(&events);
        let foreground = route == Route::ForegroundHid;
        let mut count: u32 = 0;
        let mut pressed = Pressed::default();
        for (index, event) in events.into_iter().enumerate() {
            if index > 0 {
                if let Some(stop) = self
                    .latched(foreground)
                    .or_else(|| boundary_stop(self.backend.as_ref(), watch, window))
                {
                    return self.stopped(pressed, (&route, tag, window), (count, of), stop);
                }
            }
            if let InputEvent::Text(text) = event {
                // Between scalars as between events (R53): the stop latch first, then the watch.
                let guard = &mut self.guard;
                let control = &mut self.funnel.control;
                // Kept, because the listener may hear again before the backend returns: what the user
                // pressed in between is lost.
                let mut unheard = None;
                let mut interrupt = |backend: &mut dyn Backend| {
                    let mut holds = backend.holds();
                    guard.observe(&mut || backend.stop_listener(), holds.as_mut());
                    // Only noted here: the lease ends once the backend returns.
                    control.observe_guard();
                    unheard = unheard.take().or_else(|| guard.running_refusal());
                    let is_withdrawn = control.is_consent_withdrawn(guard, backend);
                    guard.latch().is_some()
                        || is_withdrawn
                        || unheard.is_some()
                        || control.guard_refusal(foreground).is_some()
                        || boundary_stop(backend, watch, window).is_some()
                };
                let delivery = self
                    .backend
                    .post_text(&text, route.clone(), tag, &mut interrupt);
                count = count.saturating_add(delivery.sent);
                self.down = Down::Possibly;
                if let Some(refusal) = delivery.refusal {
                    return self.stopped(
                        pressed,
                        (&route, tag, window),
                        (count, of),
                        Stop::Refused(refusal),
                    );
                }
                if delivery.interrupted {
                    let stop = self
                        .latched(foreground)
                        .or(unheard.map(Stop::Refused))
                        .or_else(|| boundary_stop(self.backend.as_ref(), watch, window))
                        .unwrap_or(Stop::Intervened);
                    return self.stopped(pressed, (&route, tag, window), (count, of), stop);
                }
                continue;
            }
            let input = TaggedInput { event, tag };
            match self.backend.post_input(&input, route.clone()) {
                Ok(delivered) => {
                    count = count.saturating_add(delivered.count);
                    self.down = Down::Possibly;
                    if delivered.count > 0 {
                        pressed.sent(&input.event);
                    }
                    if let (Route::ForegroundHid, InputEvent::PointerMove(point)) =
                        (&route, &input.event)
                    {
                        self.funnel.control.pointer_sent(*point);
                    }
                }
                Err(refusal) => {
                    return self.stopped(
                        pressed,
                        (&route, tag, window),
                        (count, of),
                        Stop::Refused(refusal),
                    );
                }
            }
        }
        Outcome {
            count,
            of,
            stop: None,
            still_down: false,
        }
    }

    /// A send that ends early leaves nothing down, its caller's earlier holds included: the rest of
    /// the stroke that would have released them is not coming. It lets go before the lease ends, so
    /// nothing is dropped on the restored desktop.
    fn stopped(
        &mut self,
        pressed: Pressed,
        (route, tag, window): (&Route, u64, Option<&str>),
        (count, of): (u32, u32),
        stop: Stop,
    ) -> Outcome {
        // The stroke first: a backend that keeps its own holds would refuse a release it no longer owes.
        let is_stroke_down = self.let_go(pressed, (route, tag), window);
        let still_down = self.release_holds().is_err() || is_stroke_down;
        if self.guard.latch().is_none() {
            self.poll_guard();
        }
        // As a new foreground call that is refused after it took the lease.
        if let (
            Route::ForegroundHid,
            Stop::Refused(Refusal {
                code: EngineCode::StopPathUnavailable,
                ..
            }),
        ) = (route, &stop)
        {
            self.control_release();
        }
        Outcome {
            count,
            of,
            stop: Some(stop),
            still_down,
        }
    }
}
