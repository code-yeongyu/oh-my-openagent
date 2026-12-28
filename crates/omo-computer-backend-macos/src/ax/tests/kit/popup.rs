//! A scripted popup button. Pressing the button opens its menu (and publishes the options a
//! closed native popup withholds); pressing an option makes the popup report that title.

use super::fake::{node, FakeAx};
use crate::ax::seam::{Attributes, Element, Notified};

/// What the app does with a pressed option.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Takes {
    Now,
    /// The value changes after this many milliseconds, with a notification.
    After(u64),
    /// The value changes after this many milliseconds and nothing is notified.
    Silently(u64),
    Never,
}

pub struct FakePopup {
    pub button: Element,
    pub takes: Takes,
    /// How often its menu was opened.
    pub opened: u32,
    /// Children published once the menu opens.
    pub withheld: Vec<Element>,
    /// The value it reports from a time on.
    due: Option<(u64, String)>,
}

impl FakeAx {
    /// Popup `button` with `children` already in the tree.
    pub fn popup(&mut self, button: Element, children: Vec<Element>, takes: Takes) {
        let shown = Attributes {
            value: Some("before".into()),
            ..node("AXPopUpButton")
        };
        self.add(button, shown, children);
        self.popup = Some(FakePopup {
            button,
            takes,
            opened: 0,
            withheld: Vec::new(),
            due: None,
        });
    }

    pub fn option(&mut self, element: Element, title: &str) {
        let titled = Attributes {
            title: Some(title.to_owned()),
            ..node("AXMenuItem")
        };
        self.add(element, titled, Vec::new());
    }

    /// The popup's side of a performed action.
    pub fn popup_acted(&mut self, element: Element, action: &str) {
        let Some(popup) = self.popup.as_mut() else {
            return;
        };
        if element == popup.button {
            if action == "AXPress" || action == "AXShowMenu" {
                popup.opened += 1;
                let published = std::mem::take(&mut popup.withheld);
                let button = self.nodes.get_mut(&element).expect("popup");
                button.1.extend(published);
            }
            return;
        }
        let Some((Attributes { title, .. }, _)) = self.nodes.get(&element) else {
            return;
        };
        let title = title.clone().unwrap_or_default();
        let (delay, notifies) = match popup.takes {
            Takes::Now => (0, false),
            Takes::After(delay) => (delay, true),
            Takes::Silently(delay) => (delay, false),
            Takes::Never => return,
        };
        popup.due = Some((self.now + delay, title));
        if notifies {
            let changed = Notified {
                notification: "AXValueChanged".into(),
                pid: 70,
                element: popup.button,
                window: Some(7),
            };
            self.queue.push_back((self.now + delay, changed));
        }
    }

    /// Shows the chosen title once it is due.
    pub fn popup_settles(&mut self) {
        let now = self.now;
        let Some(popup) = self.popup.as_mut() else {
            return;
        };
        if let Some((_, title)) = popup.due.take_if(|(at, _)| *at <= now) {
            let button = self.nodes.get_mut(&popup.button).expect("popup");
            button.0.value = Some(title);
        }
    }
}
