//! The four handlers. Each callback runs on a UIA thread, turns its event into a [`Change`]
//! and hands it to the bounded feed (a full feed drops it; the next one wakes the settle).
//! Registration is idempotent: a handler already registered for a window answers as taken,
//! so a registration answered late cannot register the same handler twice.

use std::collections::BTreeMap;
use std::sync::mpsc::SyncSender;

use uiautomation::events::UIEventType;
use uiautomation::events::{
    CustomEventHandlerFn, CustomFocusChangedEventHandlerFn, CustomPropertyChangedEventHandlerFn,
    CustomStructureChangedEventHandlerFn, UIEventHandler, UIFocusChangedEventHandler,
    UIPropertyChangedEventHandler, UIStructureChangeEventHandler,
};
use uiautomation::types::{StructureChangeType, TreeScope, UIProperty};
use uiautomation::variants::Variant;
use uiautomation::{UIAutomation, UIElement, UITreeWalker};

use super::owner::root_of;
use crate::uia::handlers::{
    automation_kind, property_kind, structure_kind, Handler, HandlerSet, AUTOMATION_EVENTS,
    FOCUS_KIND, PROPERTIES,
};
use crate::uia::seam::Change;

#[derive(Default)]
struct Registered {
    element: Option<UIElement>,
    automation: Option<UIEventHandler>,
    property: Option<UIPropertyChangedEventHandler>,
    structure: Option<UIStructureChangeEventHandler>,
}

pub struct Listeners {
    sink: SyncSender<Change>,
    walker: UITreeWalker,
    focus: Option<UIFocusChangedEventHandler>,
    windows: BTreeMap<u32, Registered>,
}

fn events() -> Vec<UIEventType> {
    AUTOMATION_EVENTS
        .iter()
        .filter_map(|(id, _)| UIEventType::try_from(*id).ok())
        .collect()
}

fn properties() -> Vec<UIProperty> {
    PROPERTIES
        .iter()
        .filter_map(|(id, _)| UIProperty::try_from(*id).ok())
        .collect()
}

fn remove_automation(client: &UIAutomation, element: &UIElement, handler: &UIEventHandler) {
    for event in events() {
        let _ = client.remove_automation_event_handler(event, element, handler);
    }
}

impl Listeners {
    pub fn new(sink: SyncSender<Change>, walker: UITreeWalker) -> Self {
        Self {
            sink,
            walker,
            focus: None,
            windows: BTreeMap::new(),
        }
    }

    /// Registers `wanted` on `hwnd`'s element and answers what is registered now.
    pub fn add(
        &mut self,
        client: &UIAutomation,
        hwnd: u32,
        element: &UIElement,
        wanted: HandlerSet,
    ) -> HandlerSet {
        let mut took = HandlerSet::EMPTY;
        for handler in wanted.iter() {
            if self.add_one(client, hwnd, element, handler) {
                took = took.with(handler);
            }
        }
        took
    }

    fn add_one(
        &mut self,
        client: &UIAutomation,
        hwnd: u32,
        element: &UIElement,
        handler: Handler,
    ) -> bool {
        if handler == Handler::Focus {
            if self.focus.is_none() {
                let sink = self.sink.clone();
                let walker = self.walker.clone();
                let on_focus: Box<CustomFocusChangedEventHandlerFn> = Box::new(move |sender| {
                    let _ = sink.try_send(Change {
                        kind: FOCUS_KIND.to_owned(),
                        window: root_of(&walker, sender),
                    });
                    Ok(())
                });
                let focus = UIFocusChangedEventHandler::from(on_focus);
                if client.add_focus_changed_event_handler(None, &focus).is_ok() {
                    self.focus = Some(focus);
                }
            }
            return self.focus.is_some();
        }
        let sink = self.sink.clone();
        let entry = self.windows.entry(hwnd).or_default();
        entry.element.get_or_insert_with(|| element.clone());
        let send = move |kind: String| {
            let _ = sink.try_send(Change {
                kind,
                window: Some(hwnd),
            });
        };
        match handler {
            Handler::Automation if entry.automation.is_none() => {
                let on_event: Box<CustomEventHandlerFn> = Box::new(move |_, event: UIEventType| {
                    send(automation_kind(event as i32));
                    Ok(())
                });
                let automation = UIEventHandler::from(on_event);
                let all = events().into_iter().all(|event| {
                    client
                        .add_automation_event_handler(
                            event,
                            element,
                            TreeScope::Subtree,
                            None,
                            &automation,
                        )
                        .is_ok()
                });
                if all {
                    entry.automation = Some(automation);
                } else {
                    remove_automation(client, element, &automation);
                }
                all
            }
            Handler::Property if entry.property.is_none() => {
                let on_property: Box<CustomPropertyChangedEventHandlerFn> =
                    Box::new(move |_, property: UIProperty, _: Variant| {
                        send(property_kind(property as i32));
                        Ok(())
                    });
                let property = UIPropertyChangedEventHandler::from(on_property);
                let ok = client
                    .add_property_changed_event_handler(
                        element,
                        TreeScope::Subtree,
                        None,
                        &property,
                        &properties(),
                    )
                    .is_ok();
                if ok {
                    entry.property = Some(property);
                }
                ok
            }
            Handler::Structure if entry.structure.is_none() => {
                let on_structure: Box<CustomStructureChangedEventHandlerFn> =
                    Box::new(move |_, change: StructureChangeType, _| {
                        send(structure_kind(change as i32));
                        Ok(())
                    });
                let structure = UIStructureChangeEventHandler::from(on_structure);
                let ok = client
                    .add_structure_changed_event_handler(
                        element,
                        TreeScope::Subtree,
                        None,
                        &structure,
                    )
                    .is_ok();
                if ok {
                    entry.structure = Some(structure);
                }
                ok
            }
            Handler::Automation | Handler::Property | Handler::Structure | Handler::Focus => true,
        }
    }

    /// Removes the handlers of a closed window (the focus handler stays).
    pub fn remove(&mut self, client: &UIAutomation, hwnd: u32) {
        let Some(registered) = self.windows.remove(&hwnd) else {
            return;
        };
        let Some(element) = registered.element else {
            return;
        };
        if let Some(automation) = registered.automation {
            remove_automation(client, &element, &automation);
        }
        if let Some(property) = registered.property {
            let _ = client.remove_property_changed_event_handler(&element, &property);
        }
        if let Some(structure) = registered.structure {
            let _ = client.remove_structure_changed_event_handler(&element, &structure);
        }
    }

    /// Removes every handler at thread exit.
    pub fn clear(&mut self, client: &UIAutomation) {
        let _ = client.remove_all_event_handlers();
        self.windows.clear();
        self.focus = None;
    }
}
