//! Input: the one sink every posted event lands in, with the cursor and held keys it moves.

use omo_computer_core::backend::{
    BackendResult, Delivered, InputEvent, Refusal, Route, TaggedInput,
};
use omo_computer_core::error::{EngineCode, Reason};

use crate::backend::FakeBackend;
use crate::input_tap::TappedInput;
use crate::method::FakeMethod;
use crate::scenario::TapKind;
use crate::sink::quoted;

fn event_line(event: &InputEvent) -> String {
    match event {
        InputEvent::PointerMove(point) => format!("pointer_move x={} y={}", point.x, point.y),
        InputEvent::Button { button, down } => {
            format!("button {button:?} down={down}").to_lowercase()
        }
        InputEvent::Key { key, down } => format!("key {} down={down}", quoted(key)),
        InputEvent::Scroll { dx, dy } => format!("scroll dx={dx} dy={dy}"),
        InputEvent::Text(text) => format!("text {}", quoted(text)),
    }
}

/// What a press holds down, as the sink names it.
fn held_label(event: &InputEvent) -> Option<(String, bool)> {
    match event {
        InputEvent::Key { key, down } => Some((format!("key {}", quoted(key)), *down)),
        InputEvent::Button { button, down } => {
            Some((format!("button {button:?}").to_lowercase(), *down))
        }
        InputEvent::PointerMove(_) | InputEvent::Scroll { .. } | InputEvent::Text(_) => None,
    }
}

fn tap_kind(event: &InputEvent) -> TapKind {
    match event {
        InputEvent::Key { key, .. } if key.eq_ignore_ascii_case("escape") => TapKind::Escape,
        InputEvent::Key { .. } | InputEvent::Text(_) => TapKind::Key,
        InputEvent::PointerMove(_) | InputEvent::Button { .. } | InputEvent::Scroll { .. } => {
            TapKind::Pointer
        }
    }
}

impl FakeBackend {
    pub(super) fn record_input(
        &mut self,
        input: &TaggedInput,
        route: &Route,
    ) -> BackendResult<Delivered> {
        self.call(FakeMethod::of_input(&input.event), |state, _| {
            match &input.event {
                InputEvent::PointerMove(point) => state.cursor = Some(*point),
                InputEvent::Key { key, down: true } => {
                    state.held.insert(key.clone());
                }
                InputEvent::Key { key, down: false } => {
                    state.held.remove(key);
                }
                _ => {}
            }
            // A background input reaches only a listed, live address: a window by its id, a
            // process by the pid of one of its live windows (review L1 of #13788).
            let addressed = match route {
                Route::BackgroundWindow { window } => {
                    state.windows.iter().any(|w| &w.id == window) && !state.exited.contains(window)
                }
                Route::BackgroundPid { pid } => state
                    .windows
                    .iter()
                    .any(|w| w.pid == *pid && !state.exited.contains(&w.id)),
                Route::Ax | Route::ForegroundHid => true,
            };
            if !addressed {
                return Err(Refusal::new(
                    EngineCode::BackgroundUnavailable,
                    Reason::TargetUnknown,
                ));
            }
            let refused = state.scenario.background_wheel_refused;
            if refused
                && matches!(input.event, InputEvent::Scroll { .. })
                && *route != Route::ForegroundHid
            {
                return Err(Refusal::new(
                    EngineCode::BackgroundUnavailable,
                    Reason::PointerHw,
                ));
            }
            state.last_input_window = match route {
                Route::BackgroundWindow { window } => Some(window.clone()),
                _ => None,
            };
            if state.tap_open && *route == Route::ForegroundHid {
                let at_ms = self.clock.now_ms();
                state.tapped_posts.push_back(TappedInput {
                    at_ms,
                    kind: tap_kind(&input.event),
                    tag: Some(input.tag),
                    posted: true,
                });
            }
            // The sink line keeps its pre-21a spelling; the address is read through
            // `last_input_window`.
            let address = route;
            let route = match route {
                Route::Ax => "ax",
                Route::BackgroundWindow { .. } => "backgroundwindow",
                Route::BackgroundPid { .. } => "backgroundpid",
                Route::ForegroundHid => "foregroundhid",
            };
            self.sink.record(format!(
                "post_input route={route} tag={} {}",
                input.tag,
                event_line(&input.event)
            ));
            match held_label(&input.event) {
                Some((label, true)) => drop(state.engine_down.insert(label)),
                Some((label, false)) => drop(state.engine_down.remove(&label)),
                None => {}
            }
            state.load_on_return(&input.event, address, self.clock.now_ms());
            Ok(Delivered { count: 1, of: 1 })
        })
    }
}
