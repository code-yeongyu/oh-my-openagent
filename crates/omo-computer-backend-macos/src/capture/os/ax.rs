//! The AX side of the listing: the frontmost application, and a window's minimized,
//! focused-in-its-app and title facts, and making one the key window. A window is matched to its window number through the private
//! `_AXUIElementGetWindow` when it resolves, else by frame.

use std::ffi::{c_void, CStr};
use std::time::Duration;

use super::cf::{self, cf_string, CfRef, CgPoint, CgSize, Owned};
use super::symbols;
use crate::capture::types::{AxWindow, AxWindowFacts, CgWindow};

const AX_SUCCESS: i32 = 0;
const VALUE_CGPOINT: u32 = 1;
const VALUE_CGSIZE: u32 = 2;
/// How long one question of the window listing waits for an application.
const LISTING_LIMIT: Duration = Duration::from_millis(250);

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXUIElementCreateApplication(pid: i32) -> CfRef;
    fn AXUIElementCreateSystemWide() -> CfRef;
    fn AXUIElementGetPid(element: CfRef, pid: *mut i32) -> i32;
    fn AXUIElementCopyAttributeValue(element: CfRef, attribute: CfRef, value: *mut CfRef) -> i32;
    fn AXValueGetValue(value: CfRef, kind: u32, out: *mut c_void) -> bool;
    fn AXUIElementSetAttributeValue(element: CfRef, attribute: CfRef, value: CfRef) -> i32;
    fn AXUIElementPerformAction(element: CfRef, action: CfRef) -> i32;
    fn AXUIElementSetMessagingTimeout(element: CfRef, seconds: f32) -> i32;
    static kCFBooleanTrue: CfRef;
}

type GetWindow = unsafe extern "C" fn(CfRef, *mut u32) -> i32;

pub(crate) fn attribute(element: CfRef, name: &CStr) -> Option<Owned> {
    let key = cf_string(name)?;
    let mut value: CfRef = std::ptr::null();
    // SAFETY: `element` is an AXUIElement, `key` a CFString; a success returns a +1 value.
    let status = unsafe { AXUIElementCopyAttributeValue(element, key.get(), &raw mut value) };
    if status == AX_SUCCESS {
        Owned::new(value)
    } else {
        None
    }
}

fn frame_matches(element: CfRef, window: &CgWindow) -> bool {
    let mut point = CgPoint::default();
    let mut size = CgSize::default();
    let read = |name: &CStr, kind: u32, out: *mut c_void| {
        // SAFETY: `out` matches `kind`'s layout.
        attribute(element, name).is_some_and(|v| unsafe { AXValueGetValue(v.get(), kind, out) })
    };
    read(c"AXPosition", VALUE_CGPOINT, (&raw mut point).cast())
        && read(c"AXSize", VALUE_CGSIZE, (&raw mut size).cast())
        && (point.x - window.bounds.x).abs() < 1.0
        && (point.y - window.bounds.y).abs() < 1.0
        && (size.width - window.bounds.width).abs() < 1.0
        && (size.height - window.bounds.height).abs() < 1.0
}

fn window_number(element: CfRef) -> Option<u32> {
    let get = symbols::lookup::<GetWindow>(c"_AXUIElementGetWindow")?;
    let mut number = 0u32;
    // SAFETY: the resolved symbol has this signature (macos-spi.tsv names it).
    (unsafe { get(element, &raw mut number) } == AX_SUCCESS).then_some(number)
}

fn same_window(element: CfRef, window: &CgWindow) -> bool {
    window_number(element).map_or_else(
        || frame_matches(element, window),
        |number| number == window.number,
    )
}

/// The pid of the frontmost application; `None` without the Accessibility grant or when no
/// application is frontmost.
pub fn frontmost_pid() -> Option<u32> {
    // SAFETY: plain call; the result is a +1 AXUIElement.
    let system = Owned::new(unsafe { AXUIElementCreateSystemWide() })?;
    let app = attribute(system.get(), c"AXFocusedApplication")?;
    let mut pid = 0i32;
    // SAFETY: `app` is an AXUIElement and `pid` an i32 the call writes.
    let status = unsafe { AXUIElementGetPid(app.get(), &raw mut pid) };
    (status == AX_SUCCESS)
        .then_some(pid)
        .and_then(|p| u32::try_from(p).ok())
}

/// What accessibility says of `window`.
pub fn facts(window: &CgWindow) -> AxWindow {
    let Some(app) = application(window.pid, LISTING_LIMIT) else {
        return AxWindow::Unanswered;
    };
    let Some(windows) = attribute(app.get(), c"AXWindows") else {
        return AxWindow::Unanswered;
    };
    let focused = attribute(app.get(), c"AXFocusedWindow");
    let mut are_all_named = true;
    // SAFETY: `windows` is a CFArray of AXUIElements.
    let count = unsafe { cf::CFArrayGetCount(windows.get()) };
    for index in 0..count {
        // SAFETY: `index` is in bounds; the element is owned by the array.
        let element = unsafe { cf::CFArrayGetValueAtIndex(windows.get(), index) };
        if same_window(bounded(element, LISTING_LIMIT), window) {
            return AxWindow::Known(AxWindowFacts {
                minimized: attribute(element, c"AXMinimized").is_some_and(|v| cf::boolean(v.get())),
                // SAFETY: both are AXUIElements; AX hands out distinct references to one window.
                focused_in_app: focused
                    .as_ref()
                    .is_some_and(|f| unsafe { cf::CFEqual(f.get(), element) }),
                title: attribute(element, c"AXTitle").and_then(|v| cf::string(v.get())),
            });
        }
        are_all_named = are_all_named && window_number(element).is_some();
    }
    if are_all_named {
        AxWindow::NotListed
    } else {
        AxWindow::Unanswered
    }
}

/// The element with a short timeout of its own: a child does not inherit its application's.
fn bounded(element: CfRef, limit: Duration) -> CfRef {
    // SAFETY: a live AXUIElement.
    unsafe { AXUIElementSetMessagingTimeout(element, limit.as_secs_f32()) };
    element
}

fn application(pid: u32, limit: Duration) -> Option<Owned> {
    let pid = i32::try_from(pid).ok()?;
    // SAFETY: plain call; the result is a +1 AXUIElement.
    let app = Owned::new(unsafe { AXUIElementCreateApplication(pid) })?;
    bounded(app.get(), limit);
    Some(app)
}

/// The number of `pid`'s focused window; `None` when it has none or does not say.
pub fn key_window(pid: u32, limit: Duration) -> Option<u32> {
    window_number(attribute(application(pid, limit)?.get(), c"AXFocusedWindow")?.get())
}

/// Whether accessibility answers `pid` itself in place of its windows.
pub fn answers_itself(pid: u32, limit: Duration) -> bool {
    let listed = application(pid, limit).and_then(|app| attribute(app.get(), c"AXWindows"));
    // SAFETY: `AXWindows` is a CFArray of AXUIElements.
    let Some(windows) = listed.filter(|all| unsafe { cf::CFArrayGetCount(all.get()) } > 0) else {
        return false;
    };
    // SAFETY: the array is not empty, and owns the element.
    let first = unsafe { cf::CFArrayGetValueAtIndex(windows.get(), 0) };
    attribute(bounded(first, limit), c"AXRole")
        .and_then(|role| cf::string(role.get()))
        .is_some_and(|role| role == "AXApplication")
}

/// Raises `window` and makes it its application's main window; `false` when it is not listed or
/// refuses.
pub fn make_key(window: &CgWindow, limit: Duration) -> bool {
    let Some(windows) =
        application(window.pid, limit).and_then(|app| attribute(app.get(), c"AXWindows"))
    else {
        return false;
    };
    let (Some(main), Some(raise)) = (cf_string(c"AXMain"), cf_string(c"AXRaise")) else {
        return false;
    };
    // SAFETY: `windows` is a CFArray of AXUIElements.
    let count = unsafe { cf::CFArrayGetCount(windows.get()) };
    (0..count)
        // SAFETY: `index` is in bounds; the element is owned by the array.
        .map(|index| {
            bounded(
                unsafe { cf::CFArrayGetValueAtIndex(windows.get(), index) },
                limit,
            )
        })
        .find(|element| same_window(*element, window))
        // SAFETY: a live element, attribute and action name; the CFBoolean lives for the process.
        .is_some_and(|element| unsafe {
            AXUIElementSetAttributeValue(element, main.get(), kCFBooleanTrue) == AX_SUCCESS
                && AXUIElementPerformAction(element, raise.get()) == AX_SUCCESS
        })
}
