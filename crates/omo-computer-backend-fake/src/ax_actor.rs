//! `AxActor` for the fake: one sink line per write that goes out, and what the element does with it.
//! Beside it, the page a Return key loads: it shows once the fake clock reaches it.

use omo_computer_core::ax::{AxActor, AxHandle};
use omo_computer_core::backend::{BackendResult, Delivered, InputEvent, Refusal, Route, Semantic};
use omo_computer_core::error::{EngineCode, Reason};

use crate::ax_reader::{current_mut, locate};
use crate::backend::FakeBackend;
use crate::method::FakeMethod;
use crate::scenario::{AxNotification, BusyMark, FakeAxNode, OnSet, PageLoad};
use crate::sink::quoted;
use crate::state::{CallOutcome, FakeState};

const ONE: Delivered = Delivered { count: 1, of: 1 };
const PAGE_ROLE: &str = "webarea";

/// The node at `flat` in the order the reader counts in.
fn node_mut(root: &mut FakeAxNode, flat: usize) -> Option<&mut FakeAxNode> {
    let mut left = flat;
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if left == 0 {
            return Some(node);
        }
        left -= 1;
        stack.extend(node.children.iter_mut().rev());
    }
    None
}

fn page_mut(root: &mut FakeAxNode) -> Option<&mut FakeAxNode> {
    if root.role == PAGE_ROLE {
        return Some(root);
    }
    root.children.iter_mut().find_map(page_mut)
}

fn element(state: &mut FakeState, handle: AxHandle) -> BackendResult<&mut FakeAxNode> {
    let stale = || Refusal::bare(EngineCode::StaleRef);
    let (window, flat) = locate(state, handle).ok_or_else(stale)?;
    let root = current_mut(state, &window).ok_or_else(stale)?;
    node_mut(root, flat).ok_or_else(stale)
}

fn unsupported() -> Refusal {
    Refusal::new(EngineCode::AxUnsupported, Reason::PerformUnsupported)
}

fn name(node: &FakeAxNode) -> String {
    let name = node.native_id.as_deref().or(node.title.as_deref());
    quoted(name.unwrap_or(&node.role))
}

/// A write that is never answered has still gone out.
fn answer(outcome: CallOutcome) -> BackendResult<Delivered> {
    match outcome {
        CallOutcome::Proceed => Ok(ONE),
        CallOutcome::CannotComplete => Err(Refusal::bare(EngineCode::AxUnconfirmed)),
    }
}

impl AxActor for FakeBackend {
    fn perform(&mut self, handle: AxHandle, action: &Semantic) -> BackendResult<Delivered> {
        self.call(FakeMethod::of_action(&action.0), |state, outcome| {
            let node = element(state, handle)?;
            if !node.actions.contains(&action.0) {
                return Err(unsupported());
            }
            self.sink.record(format!(
                "ax_act node={} action={}",
                name(node),
                quoted(&action.0)
            ));
            answer(outcome)
        })
    }

    fn set_value(&mut self, handle: AxHandle, value: &str) -> BackendResult<Delivered> {
        self.call(FakeMethod::AxSetValue, |state, outcome| {
            let node = element(state, handle)?;
            if node.value.is_none() {
                return Err(unsupported());
            }
            self.sink.record(format!(
                "ax_set node={} value={}",
                name(node),
                quoted(value)
            ));
            match &node.on_set {
                None => {
                    node.value = Some(value.to_owned());
                    node.value_unread = false;
                }
                Some(OnSet::Shows(shown)) => node.value = Some(shown.clone()),
                Some(OnSet::Keeps) => {}
                Some(OnSet::Drops) => node.value = None,
                Some(OnSet::Hides) => node.value_unread = true,
            }
            answer(outcome)
        })
    }
}

fn is_return(event: &InputEvent) -> bool {
    match event {
        InputEvent::Key { key, down } => *down && key == "enter",
        InputEvent::Text(text) => text.ends_with('\n'),
        InputEvent::PointerMove(_) | InputEvent::Button { .. } | InputEvent::Scroll { .. } => false,
    }
}

impl FakeState {
    /// Starts the page load a Return key sent over `route` causes, if one is scripted.
    pub(crate) fn load_on_return(&mut self, event: &InputEvent, route: &Route, now_ms: u64) {
        if !is_return(event) {
            return;
        }
        let window = match route {
            Route::BackgroundWindow { window } => Some(window.clone()),
            Route::Ax | Route::BackgroundPid { .. } | Route::ForegroundHid => {
                let focused = self.windows.iter().find(|window| window.focused);
                focused.map(|window| window.id.clone())
            }
        };
        let Some(window) = window else { return };
        let Some(loads) = current_mut(self, &window).map(|root| &mut root.on_return) else {
            return;
        };
        if loads.is_empty() {
            return;
        }
        let load = loads.remove(0);
        let at_ms = now_ms.saturating_add(load.after_ms);
        if let Some(kind) = load.event.clone() {
            let t_ms = at_ms.saturating_sub(self.start_ms);
            let timeline = &mut self.scenario.ax_notification_timeline;
            let later = timeline.partition_point(|event| event.t_ms <= t_ms);
            let event = AxNotification {
                t_ms,
                window: window.clone(),
                kind,
                closes: false,
            };
            timeline.insert(later.max(self.ax_event_pos), event);
        }
        if let Some(indicator) = &load.indicator {
            let marks = [(now_ms, true), (at_ms, false)].map(|(at, busy)| BusyMark {
                t_ms: at.saturating_sub(self.start_ms),
                window: window.clone(),
                busy,
                indicator: Some(indicator.clone()),
            });
            self.scenario.busy_timeline.extend(marks);
        }
        self.page_loads.push((at_ms, window, load));
    }

    /// Shows every page whose time has come.
    pub(crate) fn show_loaded_pages(&mut self, now_ms: u64) {
        let (due, rest) = std::mem::take(&mut self.page_loads)
            .into_iter()
            .partition(|(at_ms, _, _)| *at_ms <= now_ms);
        self.page_loads = rest;
        let due: Vec<(u64, String, PageLoad)> = due;
        for (_, window, load) in due {
            let (Some(root), Some(title)) = (current_mut(self, &window), load.title) else {
                continue;
            };
            match page_mut(root) {
                Some(page) => page.title = Some(title),
                None => root.title = Some(title),
            }
        }
    }
}
