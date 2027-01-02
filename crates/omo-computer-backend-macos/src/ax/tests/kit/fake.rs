//! The scripted AX server's state: a node table, a fake clock that only the observer wait and
//! node reads advance, the scripted events, and counters for every call the rules care about.

use std::collections::{BTreeMap, VecDeque};

use super::popup::FakePopup;
use crate::apps::tests::kit::Mac;
use crate::ax::seam::{Attributes, AxStatus, AxValue, Element, Listed, Notified, WindowOwner};

/// The private token route: `calls` counts every use of it.
#[derive(Default)]
pub struct FakeToken {
    pub calls: u32,
    /// The elements an app answers for by token, with the window number each reports.
    pub elements: BTreeMap<Vec<u8>, (u32, Element)>,
    /// What one `window_number` IPC costs, and the slices it was offered.
    pub cost_ms: u64,
    pub slices: Vec<u64>,
}

/// A scripted tree arrival (on the role poke, or on the `AXManualAccessibility` write): after
/// `delay` the node gets `children` and one notification arrives.
pub struct OnPoke {
    pub delay: u64,
    pub node: Element,
    pub children: Vec<Element>,
}

#[derive(Default)]
pub struct FakeAx {
    pub now: u64,
    /// When the user ends the lease the reads run under.
    pub ended_at: Option<u64>,
    pub read_cost_ms: u64,
    pub nodes: BTreeMap<Element, (Attributes, Vec<Element>)>,
    pub windows: BTreeMap<u32, (WindowOwner, Element)>,
    pub apps: BTreeMap<u32, Element>,
    pub menu_bars: BTreeMap<u32, Element>,
    /// Command characters of menu items.
    pub commands: BTreeMap<Element, char>,
    pub bundles: BTreeMap<String, u32>,
    pub electron: Vec<u32>,
    pub gone: Vec<Element>,
    pub reads: BTreeMap<Element, u32>,
    pub queue: VecDeque<(u64, Notified)>,
    pub waits: u32,
    pub observed: Vec<u32>,
    pub performed: Vec<(Element, String)>,
    pub writes: Vec<(Element, String, AxValue)>,
    pub unsupported: Vec<(Element, String)>,
    pub pokes: u32,
    pub on_poke: Option<OnPoke>,
    /// The tree that arrives once `AXManualAccessibility` is written.
    pub on_manual: Option<OnPoke>,
    /// Children that appear at a time: `(at, node, children)`.
    pub pending: Vec<(u64, Element, Vec<Element>)>,
    /// Action names answered only by the separate actions IPC.
    pub action_names: BTreeMap<Element, Vec<String>>,
    pub action_reads: u32,
    /// Observer registrations that fail before one succeeds.
    pub refuse_observe: u32,
    pub token: Option<FakeToken>,
    /// `AXWindows` answers this instead of the window it was asked for.
    pub listed: Option<Listed>,
    pub popup: Option<FakePopup>,
    /// Elements whose read never answers inside its slice.
    pub hung: Vec<Element>,
    /// Elements whose actions and writes fail although the app may have run them.
    pub failing: Vec<Element>,
    /// A web page: a value lands in the field that has the focus, whichever field it was sent to.
    pub page_focus: Option<Element>,
    /// Elements whose app takes an action or a write and never answers it.
    pub unanswered: Vec<Element>,
    /// The same desktop as opening an application sees it.
    pub launching: Option<Box<Mac>>,
    /// The way up from an element to its window cannot be read in time.
    pub is_chain_unread: bool,
    /// The field the page's focus moves to just before the next write lands.
    pub focus_moves_to: Option<Element>,
    /// What the page makes of the next value it takes.
    pub reformatted: Option<String>,
}

pub fn node(role: &str) -> Attributes {
    Attributes {
        role: role.to_owned(),
        ..Attributes::default()
    }
}

fn owner(pid: u32, start: u64) -> WindowOwner {
    WindowOwner {
        pid,
        process_start: start,
        app: format!("App{pid}"),
        bundle: Some(format!("com.example.app{pid}")),
    }
}

impl FakeAx {
    pub fn add(&mut self, element: Element, attributes: Attributes, children: Vec<Element>) {
        self.nodes.insert(element, (attributes, children));
    }

    /// Window `number` of `pid` with root `element`, its app element `element + 1_000_000`.
    pub fn window(&mut self, number: u32, pid: u32, start: u64, element: Element) {
        self.windows.insert(number, (owner(pid, start), element));
        self.apps.entry(pid).or_insert(element + 1_000_000);
        self.nodes
            .entry(element + 1_000_000)
            .or_insert((node("AXApplication"), vec![element]));
    }

    /// A flat-then-deep tree: `count` nodes under `root`, `fanout` children each.
    pub fn tree(&mut self, root: Element, count: u64, fanout: u64) {
        let mut next = root + 1;
        let mut frontier = VecDeque::from([root]);
        let mut made = 1;
        self.add(root, node("AXWindow"), Vec::new());
        while let Some(parent) = frontier.pop_front() {
            for _ in 0..fanout {
                if made >= count {
                    return;
                }
                self.add(
                    next,
                    Attributes {
                        title: Some(format!("n{next}")),
                        ..node("AXButton")
                    },
                    Vec::new(),
                );
                self.nodes.get_mut(&parent).expect("parent").1.push(next);
                frontier.push_back(next);
                next += 1;
                made += 1;
            }
        }
    }

    pub(super) fn answer(&self, element: Element) -> AxStatus {
        if self.unanswered.contains(&element) {
            AxStatus::Unanswered
        } else {
            AxStatus::Done
        }
    }

    /// Queues `arrival`: its event at `now + delay`, its children visible from then on.
    pub fn schedule(&mut self, arrival: OnPoke) {
        let at = self.now + arrival.delay;
        let pid = self.windows.values().next().map_or(0, |(o, _)| o.pid);
        let window = self
            .windows
            .iter()
            .find(|(_, (_, e))| *e == arrival.node)
            .map(|(n, _)| *n);
        self.queue.push_back((
            at,
            Notified {
                notification: "AXLayoutChanged".into(),
                pid,
                element: arrival.node,
                window,
            },
        ));
        self.pending.push((at, arrival.node, arrival.children));
    }

    /// Applies every pending arrival that is due.
    pub fn arrive(&mut self) {
        let now = self.now;
        let (due, later): (Vec<_>, Vec<_>) =
            self.pending.drain(..).partition(|(at, ..)| *at <= now);
        self.pending = later;
        for (_, node, children) in due {
            if let Some(entry) = self.nodes.get_mut(&node) {
                entry.1 = children;
            }
        }
    }
}
