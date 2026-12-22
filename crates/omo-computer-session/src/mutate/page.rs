//! Return in a browser's address field: which key that is, and what the page did after it. The
//! answer comes from reads and observer events within a bound, never from a pause.

use omo_computer_core::ax::{walk, AxReader, Limits, NodeRead, Walk};
use omo_computer_core::backend::InputEvent;
use omo_computer_core::settle_profile::{SettleRegime, SETTLE_PROFILE};

use crate::settle::{feed, is_page_load, Feed};
use crate::Session;

const PAGE_ROLES: &[&str] = &["webarea", "document", "documentweb"];
const FIELD_ROLES: &[&str] = &["textfield", "combobox", "searchfield", "edit", "entry"];
/// The ids browsers give their own address field; it needs no page beside it.
const ADDRESS_IDS: &[&str] = &["WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD", "urlbar-input"];

/// What a window shows of its page: the titles, and the text of each outermost page element.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Page(Vec<String>);

impl Page {
    pub(super) fn text(&self) -> String {
        self.0.join(" | ")
    }
}

/// What the window was doing when the key went out, which decides what a later load proves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Start {
    /// No indicator and no load right before: a load that shows an indicator now began after the key.
    Idle,
    /// A load ended right before, or the indicator cannot be read: a later load may be part of an
    /// earlier one.
    Unclear,
    /// A load was running: whatever the page shows next may be its work.
    Loading,
}

/// The page as it was right before a Return in the address field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Before {
    pub(super) page: Page,
    start: Start,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum PageChange {
    /// The page reads differently now. It may have changed by itself: the report shows both texts.
    Shown(Page),
    /// The window began to load after the key, and this event said that a page finished.
    Loaded(String),
    /// Nothing in the window moved until the bound, and the page reads as before.
    Absent,
    /// Neither a change nor its absence is proven.
    Unknown,
}

/// A role without its platform's spelling: `AXWebArea` and `document web` become one word.
fn plain(role: &str) -> String {
    let word: String = role
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    word.strip_prefix("ax").map(str::to_owned).unwrap_or(word)
}

fn is(roles: &[&str], node: &NodeRead) -> bool {
    roles.contains(&plain(&node.role).as_str())
}

/// Return without a modifier. With one, browsers open the address elsewhere or not at all.
fn is_return(events: &[InputEvent]) -> bool {
    match events {
        [InputEvent::Text(text)] => text.ends_with(['\n', '\r']),
        [] => false,
        keys => keys
            .iter()
            .all(|event| matches!(event, InputEvent::Key { key, .. } if key == "enter")),
    }
}

fn read(reader: &mut dyn AxReader, window: &str) -> Option<Walk> {
    let root = reader.root(window).ok()?;
    let limits = Limits::of(reader);
    Some(walk(reader, root.node, &limits))
}

/// For each node, whether it is a page element or lies inside one.
fn within_page(walk: &Walk) -> Vec<bool> {
    let mut within: Vec<bool> = Vec::with_capacity(walk.nodes.len());
    for node in &walk.nodes {
        let parent = node.parent.and_then(|parent| within.get(parent).copied());
        within.push(parent == Some(true) || is(PAGE_ROLES, &node.read));
    }
    within
}

fn page_of(walk: &Walk) -> Page {
    let within = within_page(walk);
    let outermost = |parent: Option<usize>| {
        parent.is_none_or(|parent| within.get(parent).copied() != Some(true))
    };
    let shown = walk.nodes.iter().enumerate().filter(|(index, node)| {
        *index == 0 || (outermost(node.parent) && is(PAGE_ROLES, &node.read))
    });
    Page(
        shown
            .flat_map(|(_, node)| [&node.read.title, &node.read.description, &node.read.value])
            .flatten()
            .cloned()
            .collect(),
    )
}

/// The focus is in the address field: the one that names itself, else the first field outside the
/// page of a window that shows one.
fn focus_in_address(walk: &Walk) -> bool {
    let within = within_page(walk);
    let named = walk.nodes.iter().find(|node| {
        let id = node.read.native_id.as_deref();
        id.is_some_and(|id| ADDRESS_IDS.contains(&id))
    });
    let first = || {
        within.contains(&true).then_some(())?;
        let outside = walk.nodes.iter().zip(&within).filter(|(_, page)| !**page);
        outside
            .map(|(node, _)| node)
            .find(|node| is(FIELD_ROLES, &node.read))
    };
    named
        .or_else(first)
        .is_some_and(|node| node.read.focused == Some(true))
}

impl Session {
    /// The page `window` shows, when `events` press Return in its address field. `waited`: the
    /// admission had to wait for the window's loading indicator.
    pub(super) fn page_before(
        &mut self,
        events: &[InputEvent],
        window: &str,
        waited: bool,
    ) -> Option<Before> {
        if !is_return(events) {
            return None;
        }
        let walk = read(self.backend.ax_reader()?, window)?;
        focus_in_address(&walk).then(|| Before {
            page: page_of(&walk),
            start: self.page_start(window, waited),
        })
    }

    fn page_start(&mut self, window: &str, waited: bool) -> Start {
        let Some(mut feed) = feed(self.backend.as_mut(), &mut self.funnel.control) else {
            return Start::Unclear;
        };
        // What the observer already holds belongs to the time before the key.
        let now = feed.now_ms();
        let mut loaded = waited;
        // A window that never falls silent must not hold the key back.
        while feed.now_ms() < now.saturating_add(SETTLE_PROFILE.tick_ms) {
            let Ok(Some(event)) = feed.wait_event(now) else {
                break;
            };
            loaded |= event.window == window && is_page_load(&event.kind);
        }
        match feed.busy(window) {
            Ok(Some(_)) => Start::Loading,
            Ok(None) if !loaded => Start::Idle,
            Ok(None) | Err(_) => Start::Unclear,
        }
    }

    /// Watches the page since `before` for the first proof, for at most the cap of a navigation. The
    /// observer's events wake it, and the indicator is read again every sampling tick, because it
    /// comes and goes without an event.
    pub(super) fn page_after(&mut self, window: &str, before: &Before) -> PageChange {
        let Some(mut feed) = feed(self.backend.as_mut(), &mut self.funnel.control) else {
            let now = self
                .backend
                .ax_reader()
                .and_then(|reader| read(reader, window));
            return now
                .map(|walk| page_of(&walk))
                .filter(|now| *now != before.page)
                .map_or(PageChange::Unknown, PageChange::Shown);
        };
        let bound = SettleRegime::Navigation.numbers().cap_ms;
        let deadline = feed.now_ms().saturating_add(bound);
        let (mut still, mut began) = (true, false);
        let mut loading = before.start == Start::Loading;
        loop {
            let indicator = feed.busy(window);
            let shown = matches!(indicator, Ok(Some(_)));
            let ended = loading && !shown;
            loading = shown;
            began |= shown && before.start == Start::Idle;
            still &= !shown;
            let now = feed.now_ms();
            let last = now >= deadline;
            let tick = now.saturating_add(SETTLE_PROFILE.tick_ms).min(deadline);
            let event = match (!last).then(|| feed.wait_event(tick)).transpose() {
                Ok(event) => event.flatten().filter(|event| event.window == window),
                Err(_) => return PageChange::Unknown,
            };
            still &= event.is_none();
            if event.is_none() && !ended && !last {
                continue;
            }
            let walk = feed
                .backend()
                .ax_reader()
                .and_then(|reader| read(reader, window));
            if let Some(now) = walk.as_ref().map(page_of).filter(|now| *now != before.page) {
                return match before.start {
                    Start::Loading => PageChange::Unknown,
                    Start::Idle | Start::Unclear => PageChange::Shown(now),
                };
            }
            if let Some(event) = event.filter(|event| began && is_page_load(&event.kind)) {
                return PageChange::Loaded(event.kind);
            }
            if last {
                // An indicator nobody can read does not prove that nothing loads.
                let whole = walk.is_some_and(|walk| walk.complete);
                return if whole && still && matches!(indicator, Ok(None)) {
                    PageChange::Absent
                } else {
                    PageChange::Unknown
                };
            }
        }
    }
}
