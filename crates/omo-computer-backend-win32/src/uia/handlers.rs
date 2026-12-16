//! The four UI Automation handlers the settle watch registers, and the wire kind each callback
//! carries to the session. The kinds are the UIA names `settle::kinds` already reads:
//! `WindowOpened`, `WindowClosed`, `FocusChanged`, and `StructureChanged` / `PropertyChanged`
//! with a `:detail` suffix.

/// One of the four handlers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Handler {
    /// `AddAutomationEventHandler` for every id in [`AUTOMATION_EVENTS`], on the window subtree.
    Automation,
    /// `AddFocusChangedEventHandler`: process-wide, registered once.
    Focus,
    /// `AddPropertyChangedEventHandler` for [`PROPERTIES`], on the window subtree.
    Property,
    /// `AddStructureChangedEventHandler`, on the window subtree.
    Structure,
}

impl Handler {
    pub const ALL: [Self; 4] = [
        Self::Automation,
        Self::Focus,
        Self::Property,
        Self::Structure,
    ];

    const fn bit(self) -> u8 {
        match self {
            Self::Automation => 1,
            Self::Focus => 2,
            Self::Property => 4,
            Self::Structure => 8,
        }
    }
}

/// A set of handlers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct HandlerSet(u8);

impl HandlerSet {
    pub const EMPTY: Self = Self(0);
    pub const ALL: Self = Self(0b1111);

    #[must_use]
    pub const fn of(handlers: &[Handler]) -> Self {
        let mut bits = 0;
        let mut i = 0;
        while i < handlers.len() {
            bits |= handlers[i].bit();
            i += 1;
        }
        Self(bits)
    }

    #[must_use]
    pub const fn contains(self, handler: Handler) -> bool {
        self.0 & handler.bit() != 0
    }

    #[must_use]
    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    #[must_use]
    pub const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    #[must_use]
    pub const fn without(self, other: Self) -> Self {
        Self(self.0 & !other.0)
    }

    #[must_use]
    pub const fn with(self, handler: Handler) -> Self {
        Self(self.0 | handler.bit())
    }

    pub fn iter(self) -> impl Iterator<Item = Handler> {
        Handler::ALL.into_iter().filter(move |h| self.contains(*h))
    }
}

/// The automation events the automation handler registers, `(UIA_EVENT_ID, name)`.
pub const AUTOMATION_EVENTS: [(i32, &str); 10] = [
    (20_016, "WindowOpened"),
    (20_017, "WindowClosed"),
    (20_003, "MenuOpened"),
    (20_007, "MenuClosed"),
    (20_009, "Invoke_Invoked"),
    (20_006, "AsyncContentLoaded"),
    (20_013, "Selection_Invalidated"),
    (20_015, "Text_TextChanged"),
    (20_024, "LiveRegionChanged"),
    (20_035, "Notification"),
];

/// The properties the property handler registers, `(UIA_PROPERTY_ID, name)`.
pub const PROPERTIES: [(i32, &str); 7] = [
    (30_005, "Name"),
    (30_010, "IsEnabled"),
    (30_045, "ValueValue"),
    (30_047, "RangeValueValue"),
    (30_070, "ExpandCollapseExpandCollapseState"),
    (30_079, "SelectionItemIsSelected"),
    (30_086, "ToggleToggleState"),
];

/// `StructureChangeType` values.
const STRUCTURE_CHANGES: [&str; 6] = [
    "ChildAdded",
    "ChildRemoved",
    "ChildrenInvalidated",
    "ChildrenBulkAdded",
    "ChildrenBulkRemoved",
    "ChildrenReordered",
];

pub const FOCUS_KIND: &str = "FocusChanged";
pub const WINDOW_CLOSED_KIND: &str = "WindowClosed";

fn named(table: &[(i32, &'static str)], id: i32) -> Option<&'static str> {
    table
        .iter()
        .find(|(known, _)| *known == id)
        .map(|(_, n)| *n)
}

/// The kind of an automation event: the window events bare (so `waitFor({window})` matches),
/// every other one as `AutomationEvent:<name>`.
#[must_use]
pub fn automation_kind(event: i32) -> String {
    match named(&AUTOMATION_EVENTS, event) {
        Some(name @ ("WindowOpened" | "WindowClosed")) => name.to_owned(),
        Some(name) => format!("AutomationEvent:{name}"),
        None => format!("AutomationEvent:{event}"),
    }
}

#[must_use]
pub fn property_kind(property: i32) -> String {
    named(&PROPERTIES, property).map_or_else(
        || format!("PropertyChanged:{property}"),
        |name| format!("PropertyChanged:{name}"),
    )
}

#[must_use]
pub fn structure_kind(change: i32) -> String {
    usize::try_from(change)
        .ok()
        .and_then(|i| STRUCTURE_CHANGES.get(i))
        .map_or_else(
            || format!("StructureChanged:{change}"),
            |name| format!("StructureChanged:{name}"),
        )
}
