//! The UI Automation calls the Windows AX backend makes. [`super::os::Server`] implements them
//! on Windows over one `IUIAutomation` on a dedicated thread; tests script a fake server, so
//! every rule above the seam (one cached read per node, the deadline, the four-handler watch,
//! the busy predicate) runs on every OS.

use omo_computer_core::ax::Slice;
use omo_computer_core::listing::Rect;

use super::handlers::HandlerSet;

/// The server's id of one element it keeps alive.
pub type Element = u64;

/// The properties one cached read returns (one `BuildUpdatedCache` per node).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Props {
    /// The control type's programmatic name (`Button`, `Edit`, ...).
    pub control_type: String,
    pub class_name: Option<String>,
    pub name: Option<String>,
    pub help_text: Option<String>,
    pub automation_id: Option<String>,
    /// `ValuePattern.Value`.
    pub value: Option<String>,
    pub enabled: Option<bool>,
    pub focused: Option<bool>,
    /// `IsPassword`: the value is never read out.
    pub password: bool,
    pub selected: Option<bool>,
    pub expanded: Option<bool>,
    pub toggled: Option<bool>,
    /// Whether the element offers `RangeValue`; a progress bar without it is indeterminate.
    pub range_value: bool,
    pub aria_properties: Option<String>,
    /// The control patterns the element offers, by programmatic name.
    pub patterns: Vec<String>,
    pub bounds: Option<Rect>,
    pub child_count: u32,
    /// A hash of the `RuntimeId`, stable while the element lives.
    pub runtime_id: Option<u64>,
}

/// Who owns a top-level window: its pid, the process start and the executable's name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Owner {
    pub pid: u32,
    pub process_start: u64,
    pub app: String,
}

/// One handler callback, attributed to the top-level window it belongs to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    /// The wire kind (see [`super::handlers`]).
    pub kind: String,
    /// The top-level window as its decimal HWND; `None` when it could not be attributed.
    pub window: Option<u32>,
}

/// The UI Automation server of the desktop.
pub trait UiaServer: Send {
    /// Monotonic milliseconds.
    fn now_ms(&self) -> u64;
    fn window_owner(&mut self, hwnd: u32) -> Option<Owner>;
    /// The element of the top-level window `hwnd`.
    fn window(&mut self, hwnd: u32) -> Option<Element>;
    /// ONE cached read: the node's properties and its child count; `Read(None)` when gone.
    fn read(&mut self, element: Element, slice_ms: u64) -> Slice<Option<Props>>;
    /// The raw-view children `[from, from + count)`.
    fn children(
        &mut self,
        element: Element,
        from: u32,
        count: u32,
        slice_ms: u64,
    ) -> Slice<Vec<Element>>;
    /// Registers `wanted` on window `hwnd` and answers the handlers that took. The focus
    /// handler is process-wide: the server registers it once, whichever window asks.
    fn watch(&mut self, hwnd: u32, wanted: HandlerSet) -> HandlerSet;
    /// Removes the handlers of a window that closed.
    fn unwatch(&mut self, hwnd: u32);
    /// The next handler callback, waited for until `until_ms` and never past it (no polling,
    /// no sleep); `None` at the deadline.
    fn wait_change(&mut self, until_ms: u64) -> Option<Change>;
}
