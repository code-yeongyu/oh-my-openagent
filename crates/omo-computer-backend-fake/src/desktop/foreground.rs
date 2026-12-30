use omo_computer_core::backend::foreground::{Foreground, Origin, Visit};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::EngineCode;

use crate::backend::FakeBackend;
use crate::state::FakeState;
use crate::typing::STALL_LIMIT;

fn sample(state: &FakeState) -> Origin {
    let front = state.windows.iter().find(|w| w.focused);
    Origin {
        front_window: front.map(|w| w.id.clone()),
        key_pid: state
            .scenario
            .frontmost_pid
            .or_else(|| front.map(|w| w.pid)),
        pointer: state.cursor,
        spaces: state.scenario.foreground.spaces.clone(),
    }
}

impl Foreground for FakeBackend {
    fn origin(&mut self) -> BackendResult<Origin> {
        let mut state = self.lock();
        let elapsed = self.clock.now_ms().saturating_sub(state.start_ms);
        let script = &mut state.scenario.foreground;
        if let Some(change) = script.user_move.take_if(|change| elapsed >= change.t_ms) {
            script.spaces.insert(change.display, change.space);
        }
        Ok(sample(&state))
    }

    fn enter(&mut self, window: &str) -> BackendResult<Visit> {
        let mut state = self.lock();
        let (pid, space) = {
            let target = state
                .live_window(window)
                .ok_or(Refusal::bare(EngineCode::WindowNotFound))?;
            let space = super::geometry::display_of(&state, target).and_then(|display| {
                state
                    .scenario
                    .foreground
                    .window_spaces
                    .get(window)
                    .map(|id| (display.id.clone(), id.clone()))
            });
            (target.pid, space)
        };
        let delay = if state.scenario.foreground.enter_delay_ms.is_empty() {
            0
        } else {
            state.scenario.foreground.enter_delay_ms.remove(0)
        };
        self.clock.advance(delay);
        if state.scenario.foreground.enter_stalls {
            self.sink.record("enter stalled".to_owned());
            self.cancel.wait(STALL_LIMIT);
        }
        let script = &state.scenario.foreground;
        if !script.spaces.is_empty() && space.is_none() {
            return Err(Refusal::bare(EngineCode::SpaceUnsupported));
        }
        if !script.ignore_space_switch {
            if let Some((display, id)) = &space {
                state
                    .scenario
                    .foreground
                    .spaces
                    .insert(display.clone(), id.clone());
            }
        }
        let clicked = state.scenario.foreground.user_clicks.take();
        let front = clicked.as_deref().unwrap_or(window);
        for w in &mut state.windows {
            w.focused = w.id == front;
        }
        state.scenario.frontmost_pid = Some(pid);
        if clicked.is_some() {
            return Err(Refusal::bare(EngineCode::UserIntervened));
        }
        Ok(Visit { pid, space })
    }

    fn restore(&mut self, observed: &Origin, desired: &Origin) -> BackendResult<Origin> {
        let mut state = self.lock();
        self.clock
            .advance(state.scenario.foreground.restore_delay_ms);
        if state.scenario.foreground.restore_fails {
            return Err(Refusal::bare(EngineCode::SpaceUnsupported));
        }
        let current = sample(&state);
        if current.front_window == observed.front_window
            && desired.front_window != observed.front_window
        {
            for w in &mut state.windows {
                w.focused = Some(&w.id) == desired.front_window.as_ref();
            }
        }
        if current.key_pid == observed.key_pid && desired.key_pid != observed.key_pid {
            state.scenario.frontmost_pid = desired.key_pid;
        }
        if current.pointer == observed.pointer {
            state.cursor = desired.pointer;
        }
        for (display, id) in &desired.spaces {
            if current.spaces.get(display) == observed.spaces.get(display)
                && observed.spaces.get(display) != Some(id)
            {
                state
                    .scenario
                    .foreground
                    .spaces
                    .insert(display.clone(), id.clone());
                self.sink
                    .record(format!("restore_space display={display} space={id}"));
            }
        }
        Ok(sample(&state))
    }
}
