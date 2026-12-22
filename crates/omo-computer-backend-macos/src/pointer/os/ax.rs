//! What the target app itself says about a point. Every read is bounded: an app that hangs costs
//! a refusal or an unknown, never a stuck send.

use std::ffi::{c_void, CStr};

use omo_computer_core::listing::Rect;
use omo_computer_core::params::Point;

use crate::ax::os::{ax_elements, ffi, window_of};
use crate::capture::os::ax::attribute;
use crate::capture::os::cf::{CfRef, CgPoint, CgSize, Owned};
use crate::capture::types::CgWindow;

const READ_TIMEOUT_S: f32 = 0.25;

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXUIElementCopyElementAtPosition(app: CfRef, x: f32, y: f32, element: *mut CfRef) -> i32;
}

fn application(pid: u32) -> Option<Owned> {
    // SAFETY: plain call; +1 element.
    let app = Owned::new(unsafe { ffi::AXUIElementCreateApplication(i32::try_from(pid).ok()?) })?;
    Some(bounded(app))
}

fn bounded(element: Owned) -> Owned {
    // SAFETY: a live AXUIElement.
    unsafe { ffi::AXUIElementSetMessagingTimeout(element.get(), READ_TIMEOUT_S) };
    element
}

/// The number of the window `pid`'s own hit test finds at `point`, whatever Space it is on.
pub fn window_at(pid: u32, point: Point) -> Option<u32> {
    let app = application(pid)?;
    let mut found: CfRef = std::ptr::null();
    #[allow(clippy::cast_possible_truncation)]
    let (x, y) = (point.x as f32, point.y as f32);
    // SAFETY: a live application element; a success writes a +1 element.
    let code = unsafe { AXUIElementCopyElementAtPosition(app.get(), x, y, &raw mut found) };
    let element = Owned::new(found)?;
    (code == ffi::AX_SUCCESS)
        .then(|| window_of(element.get()))
        .flatten()
}

/// The close button's frame, from the app's accessibility window with this number.
pub fn close_button(window: &CgWindow) -> Option<Rect> {
    let app = application(window.pid)?;
    let windows = attribute(app.get(), c"AXWindows")?;
    let element = ax_elements(windows.get())
        .into_iter()
        .find(|element| window_of(element.get()) == Some(window.number))
        .map(bounded)?;
    let button = bounded(attribute(element.get(), c"AXCloseButton")?);
    let mut origin = CgPoint::default();
    let mut size = CgSize::default();
    let read = |name: &CStr, kind: u32, out: *mut c_void| {
        // SAFETY: `out` has the layout `kind` names.
        attribute(button.get(), name)
            .is_some_and(|value| unsafe { ffi::AXValueGetValue(value.get(), kind, out) })
    };
    let complete = read(c"AXPosition", ffi::VALUE_CGPOINT, (&raw mut origin).cast())
        && read(c"AXSize", ffi::VALUE_CGSIZE, (&raw mut size).cast());
    complete.then_some(Rect {
        x: origin.x,
        y: origin.y,
        width: size.width,
        height: size.height,
    })
}
