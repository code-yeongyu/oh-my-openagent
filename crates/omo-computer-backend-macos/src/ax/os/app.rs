//! What opening an application reads beyond [`AxServer`]: its window list with every role, and the
//! command character of a menu item.

use omo_computer_core::ax::Slice;

use super::ffi;
use super::observer::window_of;
use super::server::{seconds, Server};
use super::values::ax_elements;
use crate::apps::menu::{left, MenuAx};
use crate::apps::seam::{AppWindows, AxWindow};
use crate::ax::seam::Element;
use crate::capture::os::cf::{self, cf_string, CfRef, Owned};

/// `kAXMenuItemModifierNone`: Command and nothing else.
const COMMAND_ALONE: i64 = 0;

impl Server {
    /// `AXWindows` of `pid`, each entry with its own role and window number.
    pub(crate) fn app_windows(&mut self, pid: u32, slice_ms: u64) -> AppWindows {
        match Self::window_list(pid, slice_ms) {
            Ok(windows) => AppWindows::Listed(
                ax_elements(windows.get())
                    .iter()
                    .map(|element| self.app_window(element.get(), slice_ms))
                    .collect(),
            ),
            Err(none) => none,
        }
    }

    /// The role of the first entry in `AXWindows` of `pid`. `None` when there is no entry, or when
    /// the application did not answer both questions by `until_ms`.
    pub(crate) fn first_listed_role(&mut self, pid: u32, until_ms: u64) -> Option<String> {
        let windows = Self::window_list(pid, left(self, until_ms)?).ok()?;
        let first = ax_elements(windows.get()).into_iter().next()?;
        self.role(first.get(), left(self, until_ms)?)
    }

    /// `AXWindows` of `pid`, or what its absence means.
    fn window_list(pid: u32, slice_ms: u64) -> Result<Owned, AppWindows> {
        let (Some(app), Some(key)) = (Self::app_element(pid), cf_string(c"AXWindows")) else {
            return Err(AppWindows::Unsupported);
        };
        let mut windows: CfRef = std::ptr::null();
        // SAFETY: valid element and key; a success returns a +1 value.
        let code = unsafe {
            ffi::AXUIElementSetMessagingTimeout(app.get(), seconds(slice_ms));
            ffi::AXUIElementCopyAttributeValue(app.get(), key.get(), &raw mut windows)
        };
        match (code, Owned::new(windows)) {
            (ffi::AX_SUCCESS, Some(windows)) => Ok(windows),
            (ffi::AX_NO_VALUE, _) => Err(AppWindows::Listed(Vec::new())),
            (ffi::AX_CANNOT_COMPLETE, _) => Err(AppWindows::Hung),
            _ => Err(AppWindows::Unsupported),
        }
    }

    fn app_window(&self, element: CfRef, slice_ms: u64) -> AxWindow {
        AxWindow {
            role: self.role(element, slice_ms).unwrap_or_default(),
            number: window_of(element),
        }
    }

    fn role(&self, element: CfRef, slice_ms: u64) -> Option<String> {
        // SAFETY: a live AXUIElement; bounds this read and those made on it later.
        unsafe { ffi::AXUIElementSetMessagingTimeout(element, seconds(slice_ms)) };
        cf::string(self.copy(element, c"AXRole")?.get())
    }
}

impl MenuAx for Server {
    fn command(&mut self, item: Element, slice_ms: u64) -> Slice<Option<char>> {
        let Some(element) = self.get(item) else {
            return Slice::Read(None);
        };
        // SAFETY: a live AXUIElement; bounds both reads.
        unsafe { ffi::AXUIElementSetMessagingTimeout(element, seconds(slice_ms)) };
        let command = self
            .copy(element, c"AXMenuItemCmdChar")
            .and_then(|text| cf::string(text.get()));
        let Some(command) = command.and_then(|text| only(&text)) else {
            return Slice::Read(None);
        };
        let modifiers = self
            .copy(element, c"AXMenuItemCmdModifiers")
            .and_then(|mask| cf::int(mask.get()));
        Slice::Read((modifiers == Some(COMMAND_ALONE)).then_some(command))
    }
}

fn only(text: &str) -> Option<char> {
    let mut characters = text.chars();
    characters
        .next()
        .filter(|_| characters.next().is_none())
        .map(|c| c.to_ascii_uppercase())
}
