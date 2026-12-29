//! The scripted UIA server: a node table, a fake clock that only the feed wait advances, and
//! scripted handler callbacks that reach the feed only through a handler that took.

use std::collections::{BTreeMap, VecDeque};

use omo_computer_core::ax::Slice;

use crate::uia::handlers::{Handler, HandlerSet};
use crate::uia::seam::{Change, Element, Owner, Props, UiaServer};

#[derive(Default)]
pub struct FakeUia {
    pub now: u64,
    pub nodes: BTreeMap<Element, (Props, Vec<Element>)>,
    pub windows: BTreeMap<u32, (Owner, Element)>,
    /// `(at, handler, change)`: delivered only when `handler` is registered for the window.
    pub queue: VecDeque<(u64, Handler, Change)>,
    /// Handlers whose next registration fails (once each).
    pub refuse: HandlerSet,
    pub registered: BTreeMap<u32, HandlerSet>,
    pub focus: bool,
    pub watch_calls: Vec<(u32, HandlerSet)>,
    pub unwatched: Vec<u32>,
    pub hung: Vec<Element>,
}

pub fn props(control_type: &str) -> Props {
    Props {
        control_type: control_type.to_owned(),
        ..Props::default()
    }
}

pub const fn change(kind: String, window: Option<u32>) -> Change {
    Change { kind, window }
}

impl FakeUia {
    pub fn add(&mut self, element: Element, props: Props, children: Vec<Element>) {
        let props = Props {
            child_count: u32::try_from(children.len()).unwrap_or(u32::MAX),
            ..props
        };
        self.nodes.insert(element, (props, children));
    }

    /// Window `hwnd` of `pid` with root `element` (a `Window` with no children yet).
    pub fn window(&mut self, hwnd: u32, pid: u32, element: Element) {
        let owner = Owner {
            pid,
            process_start: 1_000,
            app: format!("app{pid}.exe"),
        };
        self.windows.insert(hwnd, (owner, element));
        self.nodes
            .entry(element)
            .or_insert_with(|| (props("Window"), Vec::new()));
    }

    pub fn script(&mut self, at: u64, handler: Handler, kind: String, window: Option<u32>) {
        self.queue.push_back((at, handler, change(kind, window)));
    }

    fn delivers(&self, handler: Handler, window: Option<u32>) -> bool {
        match handler {
            Handler::Focus => self.focus,
            _ => window.is_some_and(|w| {
                self.registered
                    .get(&w)
                    .is_some_and(|set| set.contains(handler))
            }),
        }
    }
}

impl UiaServer for FakeUia {
    fn now_ms(&self) -> u64 {
        self.now
    }

    fn window_owner(&mut self, hwnd: u32) -> Option<Owner> {
        self.windows.get(&hwnd).map(|(o, _)| o.clone())
    }

    fn window(&mut self, hwnd: u32) -> Option<Element> {
        self.windows.get(&hwnd).map(|(_, e)| *e)
    }

    fn read(&mut self, element: Element, _slice_ms: u64) -> Slice<Option<Props>> {
        if self.hung.contains(&element) {
            return Slice::Hung;
        }
        Slice::Read(self.nodes.get(&element).map(|(p, _)| p.clone()))
    }

    fn children(&mut self, element: Element, from: u32, count: u32, _: u64) -> Slice<Vec<Element>> {
        let all = self
            .nodes
            .get(&element)
            .map(|(_, c)| c.clone())
            .unwrap_or_default();
        let from = usize::try_from(from).unwrap_or(usize::MAX);
        let count = usize::try_from(count).unwrap_or(usize::MAX);
        Slice::Read(all.into_iter().skip(from).take(count).collect())
    }

    fn watch(&mut self, hwnd: u32, wanted: HandlerSet) -> HandlerSet {
        self.watch_calls.push((hwnd, wanted));
        let refused = self.refuse;
        self.refuse = self.refuse.without(wanted);
        let took = wanted.without(refused);
        self.focus |= took.contains(Handler::Focus);
        let entry = self.registered.entry(hwnd).or_default();
        *entry = entry.union(took);
        took
    }

    fn unwatch(&mut self, hwnd: u32) {
        self.unwatched.push(hwnd);
        self.registered.remove(&hwnd);
    }

    fn wait_change(&mut self, until_ms: u64) -> Option<Change> {
        while let Some((at, handler, change)) = self.queue.front().cloned() {
            if at > until_ms {
                break;
            }
            self.queue.pop_front();
            self.now = self.now.max(at);
            if self.delivers(handler, change.window) {
                return Some(change);
            }
        }
        self.now = self.now.max(until_ms);
        None
    }
}
