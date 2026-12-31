//! Where a window's Space sits, judged per display. macOS keeps one current Space per display
//! (`SLSCopyManagedDisplaySpaces`), so a window is judged against the display that owns its
//! Space, never against the one global active Space.

use std::collections::BTreeMap;

use omo_computer_core::listing::Placement;

/// Why a Space read answered nothing. Every fault places the window `Unknown`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpaceFault {
    /// A SkyLight symbol did not resolve on this OS.
    SymbolMissing,
    /// The process has no window-server connection.
    NoConnection,
    /// The call answered null.
    NoAnswer,
    /// The answer held something other than Space ids.
    Malformed,
}

/// One managed display's Spaces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedDisplay {
    /// The Space the display shows; `None` when its record cannot be read.
    pub current: Option<u64>,
    pub spaces: Vec<u64>,
}

/// The two Space reads placement needs.
pub trait SpaceReader {
    /// Every Space `number` is a member of.
    ///
    /// # Errors
    /// A [`SpaceFault`] when the memberships cannot be read whole.
    fn window_spaces(&mut self, number: u32) -> Result<Vec<u64>, SpaceFault>;
    /// Every managed display. The order is the window server's, not `CGGetActiveDisplayList`'s.
    ///
    /// # Errors
    /// A [`SpaceFault`] when any display's Spaces cannot be read whole.
    fn managed_displays(&mut self) -> Result<Vec<ManagedDisplay>, SpaceFault>;
}

/// What the Space reads say of one window.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WindowSpace {
    /// The window's Space; `None` when it is unread or the window is on several.
    pub id: Option<u64>,
    pub placement: Placement,
    /// The read answered that the window is on no Space at all. Neither a fault nor displays that
    /// changed meanwhile say so.
    pub nowhere: bool,
}

/// Places `windows`. The displays are read on both sides of the memberships: when they differ,
/// a Space changed in between and the two halves describe different moments, so nothing is
/// placed.
pub fn read<R: SpaceReader + ?Sized>(
    reader: &mut R,
    windows: impl Iterator<Item = u32>,
) -> BTreeMap<u32, WindowSpace> {
    let before = reader.managed_displays();
    let members: Vec<_> = windows.map(|n| (n, reader.window_spaces(n))).collect();
    let steady = reader.managed_displays() == before;
    let displays = before.ok().filter(|_| steady);
    let is_read = displays.is_some();
    let spaces = by_space(&displays.unwrap_or_default());
    members
        .into_iter()
        .map(|(number, ids)| {
            let nowhere = is_read && ids.as_ref().is_ok_and(Vec::is_empty);
            let space = judge(&ids.unwrap_or_default(), &spaces);
            (number, WindowSpace { nowhere, ..space })
        })
        .collect()
}

/// The placement each managed Space gives its windows. A Space two records claim, and every
/// Space of a display whose current one is not among its own, is `Unknown`.
fn by_space(displays: &[ManagedDisplay]) -> BTreeMap<u64, Placement> {
    let mut spaces = BTreeMap::new();
    for display in displays {
        let current = display.current.filter(|id| display.spaces.contains(id));
        for &id in &display.spaces {
            let placement = match current {
                Some(current) if current == id => Placement::Current,
                Some(_) => Placement::Other,
                None => Placement::Unknown,
            };
            spaces
                .entry(id)
                .and_modify(|claimed| *claimed = Placement::Unknown)
                .or_insert(placement);
        }
    }
    spaces
}

fn judge(ids: &[u64], spaces: &BTreeMap<u64, Placement>) -> WindowSpace {
    let id = match ids {
        [id] => Some(*id),
        _ => None,
    };
    let placement = ids
        .iter()
        .map(|id| spaces.get(id).copied().unwrap_or_default())
        .reduce(both)
        .unwrap_or_default();
    WindowSpace {
        id,
        placement,
        nowhere: false,
    }
}

/// A window on several Spaces (an all-Spaces window) is `Current` when any of them is showing.
/// One Space no display accounts for leaves the whole window `Unknown`.
fn both(a: Placement, b: Placement) -> Placement {
    match (a, b) {
        (Placement::Unknown, _) | (_, Placement::Unknown) => Placement::Unknown,
        (Placement::Current, _) | (_, Placement::Current) => Placement::Current,
        (Placement::Other, Placement::Other) => Placement::Other,
    }
}
