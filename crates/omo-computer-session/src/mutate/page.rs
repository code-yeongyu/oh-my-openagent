//! Return in a browser's address field: which key that is, and what the page did after it. The
//! answer comes from reads and observer events within a bound, never from a pause.

use omo_computer_core::ax::{walk, AxReader, Limits, NodeRead, Walk};
use omo_computer_core::backend::InputEvent;
use omo_computer_core::observation::SettleOutcome;
use omo_computer_core::settle_profile::SettleRegime;

use crate::settle::{feed, is_page_load, Feed, Settled};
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum PageChange {
    /// The page reads differently now.
    Shown(Page),
    /// The browser said it loaded a page, by this event.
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

fn changed(reader: Option<&mut dyn AxReader>, window: &str, before: &Page) -> Option<PageChange> {
    let now = page_of(&read(reader?, window)?);
    (now != *before).then_some(PageChange::Shown(now))
}

impl Session {
    /// The page `window` shows, when `events` press Return in its address field.
    pub(super) fn page_before(&mut self, events: &[InputEvent], window: &str) -> Option<Page> {
        if !is_return(events) {
            return None;
        }
        let walk = read(self.backend.ax_reader()?, window)?;
        focus_in_address(&walk).then(|| page_of(&walk))
    }

    /// What became of the page since `before`. The settle already watched the window for a moment;
    /// from there the wait is for events, up to the cap of a navigation.
    pub(super) fn page_after(
        &mut self,
        window: &str,
        before: &Page,
        settled: Option<&Settled>,
    ) -> PageChange {
        let change = self.watch_page(window, before, settled);
        if matches!(change, PageChange::Shown(_) | PageChange::Loaded(_)) {
            self.settle.regime = SettleRegime::Navigation;
        }
        change
    }

    fn watch_page(&mut self, window: &str, before: &Page, settled: Option<&Settled>) -> PageChange {
        if let Some(event) = settled.and_then(|settled| settled.loaded.clone()) {
            return PageChange::Loaded(event);
        }
        if let Some(change) = changed(self.backend.ax_reader(), window, before) {
            return change;
        }
        let mut still = settled.is_some_and(|settled| {
            settled.outcome == SettleOutcome::Settled && settled.last_event.is_none()
        });
        let Some(mut feed) = feed(self.backend.as_mut(), &mut self.funnel.control) else {
            return PageChange::Unknown;
        };
        let bound = SettleRegime::Navigation.numbers().cap_ms;
        let deadline = feed.now_ms().saturating_add(bound);
        while feed.now_ms() < deadline {
            match feed.wait_event(deadline) {
                Err(_) => return PageChange::Unknown,
                Ok(None) => break,
                Ok(Some(event)) if event.window != window => continue,
                Ok(Some(event)) if is_page_load(&event.kind) => {
                    return PageChange::Loaded(event.kind)
                }
                Ok(Some(_)) => still = false,
            }
            if let Some(change) = changed(feed.backend().ax_reader(), window, before) {
                return change;
            }
        }
        // An indicator nobody can read does not prove that nothing loads.
        let idle = matches!(feed.busy(window), Ok(None));
        let last = feed
            .backend()
            .ax_reader()
            .and_then(|reader| read(reader, window));
        match last {
            Some(walk) if page_of(&walk) != *before => PageChange::Shown(page_of(&walk)),
            Some(walk) if walk.complete && idle && still => PageChange::Absent,
            Some(_) | None => PageChange::Unknown,
        }
    }
}
