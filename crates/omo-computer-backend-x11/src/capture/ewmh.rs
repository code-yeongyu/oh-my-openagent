//! The EWMH client list read from the live server: stacking order, titles, `WM_CLASS`,
//! `_NET_WM_PID`, `_NET_ACTIVE_WINDOW` and `_NET_WM_DESKTOP`.

use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _};

use super::connection::X11Connection;
use super::server::{ClientWindow, XError, XServer};

/// `WM_CLASS` is `instance\0class\0`; the class names the application.
#[must_use]
pub fn wm_class(value: &[u8]) -> String {
    let mut parts = value
        .split(|&byte| byte == 0)
        .filter(|part| !part.is_empty());
    let instance = parts.next();
    parts
        .next()
        .or(instance)
        .map(|part| String::from_utf8_lossy(part).into_owned())
        .unwrap_or_default()
}

/// `_NET_WM_DESKTOP` of a window shown on every desktop.
const EVERY_DESKTOP: u32 = u32::MAX;

/// Whether a window is on the desktop shown now; `None` when the window manager does not say.
#[must_use]
pub fn on_current_desktop(window: Option<u32>, current: Option<u32>) -> Option<bool> {
    let window = window?;
    if window == EVERY_DESKTOP {
        return Some(true);
    }
    Some(window == current?)
}

impl X11Connection {
    fn words(&self, window: u32, property: u32, kind: u32) -> Result<Option<Vec<u32>>, XError> {
        let reply = self
            .conn
            .get_property(false, window, property, kind, 0, 4096)?
            .reply()?;
        Ok(reply
            .value32()
            .map(Iterator::collect)
            .filter(|words: &Vec<u32>| !words.is_empty()))
    }

    fn bytes(&self, window: u32, property: u32, kind: u32) -> Result<Option<Vec<u8>>, XError> {
        let reply = self
            .conn
            .get_property(false, window, property, kind, 0, 4096)?
            .reply()?;
        Ok((!reply.value.is_empty()).then_some(reply.value))
    }

    fn title(&self, window: u32) -> Result<String, XError> {
        let name = self.bytes(
            window,
            self.atom("_NET_WM_NAME")?,
            self.atom("UTF8_STRING")?,
        )?;
        let name = match name {
            Some(name) => Some(name),
            None => self.bytes(window, AtomEnum::WM_NAME.into(), AtomEnum::ANY.into())?,
        };
        Ok(name
            .map(|value| String::from_utf8_lossy(&value).into_owned())
            .unwrap_or_default())
    }

    /// `_NET_ACTIVE_WINDOW`, `None` when no window is active.
    pub(crate) fn active_window(&self) -> Result<Option<u32>, XError> {
        let active = self.words(
            self.screen().root,
            self.atom("_NET_ACTIVE_WINDOW")?,
            AtomEnum::WINDOW.into(),
        )?;
        Ok(active
            .and_then(|words| words.first().copied())
            .filter(|&id| id != 0))
    }

    fn client(
        &self,
        xid: u32,
        active: Option<u32>,
        current_desktop: Option<u32>,
    ) -> Result<Option<ClientWindow>, XError> {
        let Some(placement) = self.window_placement(xid)? else {
            return Ok(None);
        };
        let class = self
            .bytes(xid, AtomEnum::WM_CLASS.into(), AtomEnum::STRING.into())?
            .map(|value| wm_class(&value))
            .unwrap_or_default();
        let first = |words: Option<Vec<u32>>| words.and_then(|words| words.first().copied());
        let cardinal = AtomEnum::CARDINAL.into();
        // A client may claim any pid; it is believed only when the server knows none.
        let pid = match self.client_pid(xid)? {
            Some(pid) => Some(pid),
            None => first(self.words(xid, self.atom("_NET_WM_PID")?, cardinal)?),
        };
        let desktop = first(self.words(xid, self.atom("_NET_WM_DESKTOP")?, cardinal)?);
        Ok(Some(ClientWindow {
            xid,
            title: self.title(xid)?,
            class,
            pid,
            focused: active == Some(xid),
            desktop,
            on_current_desktop: on_current_desktop(desktop, current_desktop),
            placement,
        }))
    }

    pub(super) fn read_clients(&self) -> Result<Vec<ClientWindow>, XError> {
        let root = self.screen().root;
        let window = AtomEnum::WINDOW.into();
        let mut ids = match self.words(root, self.atom("_NET_CLIENT_LIST_STACKING")?, window)? {
            Some(ids) => ids,
            None => self
                .words(root, self.atom("_NET_CLIENT_LIST")?, window)?
                .unwrap_or_default(),
        };
        ids.reverse();
        let active = self.active_window()?;
        let current = self
            .words(
                root,
                self.atom("_NET_CURRENT_DESKTOP")?,
                AtomEnum::CARDINAL.into(),
            )?
            .and_then(|words| words.first().copied());
        let mut clients = Vec::with_capacity(ids.len());
        for xid in ids {
            if let Some(client) = self.client(xid, active, current)? {
                clients.push(client);
            }
        }
        Ok(clients)
    }
}

#[cfg(test)]
mod tests {
    use super::{on_current_desktop, wm_class, EVERY_DESKTOP};

    #[test]
    fn a_window_is_on_the_current_desktop_only_when_the_manager_says_so() {
        assert_eq!(on_current_desktop(Some(1), Some(1)), Some(true));
        assert_eq!(on_current_desktop(Some(0), Some(1)), Some(false));
        assert_eq!(on_current_desktop(Some(EVERY_DESKTOP), Some(1)), Some(true));
        assert_eq!(on_current_desktop(None, Some(1)), None);
        assert_eq!(on_current_desktop(Some(1), None), None);
    }

    #[test]
    fn wm_class_names_the_class_else_the_instance() {
        assert_eq!(wm_class(b"xterm\0XTerm\0"), "XTerm");
        assert_eq!(wm_class(b"solo\0"), "solo");
        assert_eq!(wm_class(b""), "");
    }
}
