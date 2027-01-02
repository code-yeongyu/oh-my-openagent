//! An application's keyboard focus through accessibility.

use std::ffi::CStr;

use crate::ax::os::{ffi, values};
use crate::capture::os::cf::{self, cf_string, CfRef, Owned};
use crate::capture::os::symbols;
use crate::keys::seam::{Focus, KeyTarget};

const NO_VALUE: i32 = -25212;
/// How long one read waits for the application.
const READ_TIMEOUT_S: f32 = 0.25;

type GetWindow = unsafe extern "C" fn(CfRef, *mut u32) -> i32;

/// The application did not answer, or answered something that is not what was asked for.
struct Unanswered;

fn bounded(element: Owned) -> Owned {
    // SAFETY: a live AXUIElement; a child element does not inherit its application's timeout.
    unsafe { ffi::AXUIElementSetMessagingTimeout(element.get(), READ_TIMEOUT_S) };
    element
}

fn application(pid: u32) -> Option<Owned> {
    // SAFETY: plain call; +1 element.
    Owned::new(unsafe { ffi::AXUIElementCreateApplication(i32::try_from(pid).ok()?) }).map(bounded)
}

/// The value of `name`; `None` only when the application says it has none.
fn copy(element: &Owned, name: &CStr) -> Result<Option<Owned>, Unanswered> {
    let key = cf_string(name).ok_or(Unanswered)?;
    let mut value: CfRef = std::ptr::null();
    // SAFETY: valid element and key; a success returns a +1 value.
    let code =
        unsafe { ffi::AXUIElementCopyAttributeValue(element.get(), key.get(), &raw mut value) };
    match code {
        ffi::AX_SUCCESS => Owned::new(value).map(Some).ok_or(Unanswered),
        NO_VALUE => Ok(None),
        _ => Err(Unanswered),
    }
}

fn copy_element(element: &Owned, name: &CStr) -> Result<Option<Owned>, Unanswered> {
    let Some(value) = copy(element, name)? else {
        return Ok(None);
    };
    // SAFETY: plain type-id reads on a live CF value.
    let is_element = unsafe { cf::CFGetTypeID(value.get()) == ffi::AXUIElementGetTypeID() };
    if is_element {
        Ok(Some(bounded(value)))
    } else {
        Err(Unanswered)
    }
}

fn number(window: &Owned) -> Result<u32, Unanswered> {
    let get = symbols::lookup::<GetWindow>(c"_AXUIElementGetWindow").ok_or(Unanswered)?;
    let mut number = 0u32;
    // SAFETY: the resolved symbol's signature; `window` is an AXUIElement.
    if unsafe { get(window.get(), &raw mut number) } == ffi::AX_SUCCESS {
        Ok(number)
    } else {
        Err(Unanswered)
    }
}

/// The window holding `element`, which may be the window itself.
fn window_of(element: &Owned) -> Result<u32, Unanswered> {
    let role = copy(element, c"AXRole")?.and_then(|role| cf::string(role.get()));
    if role.as_deref() == Some("AXWindow") {
        return number(element);
    }
    let window = copy_element(element, c"AXWindow")?.ok_or(Unanswered)?;
    number(&window)
}

fn focus_of(app: &Owned) -> Result<Focus, Unanswered> {
    let window = copy_element(app, c"AXFocusedWindow")?;
    let element = copy_element(app, c"AXFocusedUIElement")?;
    Ok(Focus {
        window: window.as_ref().map(number).transpose()?,
        element_window: element.as_ref().map(window_of).transpose()?,
    })
}

/// The focus of `pid`; `None` when any part of it could not be read.
pub fn read(pid: u32) -> Option<Focus> {
    focus_of(&application(pid)?).ok()
}

/// Makes the window main and focused in its application.
pub fn make_key(target: KeyTarget) -> bool {
    let window = application(target.pid)
        .and_then(|app| copy(&app, c"AXWindows").ok().flatten())
        .and_then(|windows| {
            values::ax_elements(windows.get())
                .into_iter()
                .map(bounded)
                .find(|window| matches!(number(window), Ok(found) if found == target.window))
        });
    window.is_some_and(|window| {
        [c"AXMain", c"AXFocused"].into_iter().all(|name| {
            cf_string(name).is_some_and(|name| {
                // SAFETY: valid element and name; the CFBoolean lives for the process.
                let code = unsafe {
                    ffi::AXUIElementSetAttributeValue(window.get(), name.get(), ffi::kCFBooleanTrue)
                };
                code == ffi::AX_SUCCESS
            })
        })
    })
}
