//! The menu item that opens a window, found by what macOS reports in every interface language: the
//! item's identifier (AppKit's action name) and its command character. Titles are never read.

use omo_computer_core::ax::{Slice, SLICE_MS};

use crate::ax::reader::CHILD_BATCH;
use crate::ax::seam::{AxServer, Element};

/// One leaf item of an application's own menus.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    pub element: Element,
    /// The position of its menu in the menu bar.
    pub menu: usize,
    pub identifier: Option<String>,
    /// The character that triggers it together with Command alone.
    pub command: Option<char>,
    pub enabled: bool,
}

/// An accessibility server that also reads the command character of a menu item.
pub trait MenuAx: AxServer {
    /// The character that triggers `item` together with Command and no other modifier.
    fn command(&mut self, item: Element, slice_ms: u64) -> Slice<Option<char>>;
}

/// Every leaf item of `pid`'s menus except the Apple menu, without opening one. `Hung` when the
/// application stops answering or `until_ms` passes: part of a menu bar proves nothing.
pub fn read<S: MenuAx>(server: &mut S, pid: u32, until_ms: u64) -> Slice<Vec<Item>> {
    let Some(bar) = server.menu_bar(pid) else {
        return Slice::Read(Vec::new());
    };
    walk(server, bar, until_ms).map_or(Slice::Hung, Slice::Read)
}

/// `None` when a read hung.
fn walk<S: MenuAx>(server: &mut S, bar: Element, until_ms: u64) -> Option<Vec<Item>> {
    let mut items = Vec::new();
    for (menu, title) in children(server, bar, until_ms)?
        .into_iter()
        .enumerate()
        .skip(1)
    {
        for list in children(server, title, until_ms)? {
            for element in children(server, list, until_ms)? {
                let Some(read) = answered(server.read(element, left(server, until_ms)?))? else {
                    continue;
                };
                if read.child_count > 0 {
                    continue;
                }
                let command = answered(server.command(element, left(server, until_ms)?))?;
                items.push(Item {
                    element,
                    menu,
                    identifier: read.identifier,
                    command,
                    enabled: read.enabled == Some(true),
                });
            }
        }
    }
    Some(items)
}

fn children<S: MenuAx>(server: &mut S, of: Element, until_ms: u64) -> Option<Vec<Element>> {
    let mut all = Vec::new();
    loop {
        let from = u32::try_from(all.len()).ok()?;
        let slice = left(server, until_ms)?;
        let batch = answered(server.children(of, from, CHILD_BATCH, slice))?;
        let is_last = batch.len() < CHILD_BATCH as usize;
        all.extend(batch);
        if is_last {
            return Some(all);
        }
    }
}

fn answered<T>(read: Slice<T>) -> Option<T> {
    match read {
        Slice::Read(value) => Some(value),
        Slice::Hung => None,
    }
}

/// The slice the next read may take; `None` once the time is up.
pub(crate) fn left<S: AxServer>(server: &S, until_ms: u64) -> Option<u64> {
    let left = until_ms.saturating_sub(server.now_ms()).min(SLICE_MS);
    (left > 0).then_some(left)
}

/// The item to press for a window, by the first of these that names an enabled item:
/// Command-0 in the Window menu (the menu that holds Command-M), which brings a single-window
/// application's main window back and creates nothing; AppKit's `newWindow:`; its `newDocument:`;
/// Command-N. `None` when none does, or when one names several items.
#[must_use]
pub fn opener(items: &[Item]) -> Option<Element> {
    let window_menu = items
        .iter()
        .find(|item| item.command == Some('M'))
        .map(|item| item.menu);
    let is_named = |item: &Item, name| item.identifier.as_deref() == Some(name);
    let rungs: [&dyn Fn(&Item) -> bool; 4] = [
        &|item| item.command == Some('0') && Some(item.menu) == window_menu,
        &|item| is_named(item, "newWindow:"),
        &|item| is_named(item, "newDocument:"),
        &|item| item.command == Some('N'),
    ];
    let named = rungs.iter().find_map(|rung| {
        let named: Vec<_> = items.iter().filter(|i| i.enabled && rung(i)).collect();
        (!named.is_empty()).then_some(named)
    })?;
    match named.as_slice() {
        [only] => Some(only.element),
        _ => None,
    }
}
