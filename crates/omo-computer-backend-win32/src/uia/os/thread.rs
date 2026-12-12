//! The UIA thread: the one `IUIAutomation` client (COM multithreaded), the cache request every
//! read uses (the element and its raw-view children in ONE `BuildUpdatedCache`), the elements
//! it keeps alive by id, and the four handlers. Nothing UIA ever leaves this thread except
//! plain values.

use std::collections::BTreeMap;
use std::sync::mpsc::{channel, sync_channel, Receiver, Sender};

use omo_computer_core::ax::RETAINED_OBJECTS;
use uiautomation::types::Handle;
use uiautomation::{UIAutomation, UIElement};

use super::cached;
use super::listeners::Listeners;
use crate::uia::handlers::HandlerSet;
use crate::uia::seam::{Change, Element, Props};

/// Changes the feed holds; past that a new one is dropped (the next one wakes the settle).
const CHANGE_CAPACITY: usize = 1024;

pub enum Request {
    Window(u32, Sender<Option<Element>>),
    Read(Element, Sender<Option<Props>>),
    Children(Element, Sender<Vec<Element>>),
    Watch(u32, HandlerSet, Sender<HandlerSet>),
    Unwatch(u32),
}

struct Uia {
    client: UIAutomation,
    cache: uiautomation::core::UICacheRequest,
    elements: BTreeMap<Element, UIElement>,
    children: BTreeMap<Element, Vec<Element>>,
    next: Element,
    listeners: Listeners,
}

/// Starts the thread and answers its request and change channels once the client is up.
pub fn start() -> Option<(Sender<Request>, Receiver<Change>)> {
    let (requests, inbox) = channel::<Request>();
    let (sink, changes) = sync_channel::<Change>(CHANGE_CAPACITY);
    let (ready, up) = channel::<bool>();
    std::thread::Builder::new()
        .name("omo-computer-uia".into())
        .spawn(move || {
            let Some(mut uia) = Uia::new(sink) else {
                let _ = ready.send(false);
                return;
            };
            let _ = ready.send(true);
            while let Ok(request) = inbox.recv() {
                uia.serve(request);
            }
            uia.listeners.clear(&uia.client);
        })
        .ok()?;
    up.recv().ok().filter(|up| *up)?;
    Some((requests, changes))
}

impl Uia {
    fn new(sink: std::sync::mpsc::SyncSender<Change>) -> Option<Self> {
        let client = UIAutomation::new().ok()?;
        let cache = cached::request(&client).ok()?;
        let walker = client.get_raw_view_walker().ok()?;
        Some(Self {
            client,
            cache,
            elements: BTreeMap::new(),
            children: BTreeMap::new(),
            next: 1,
            listeners: Listeners::new(sink, walker),
        })
    }

    fn serve(&mut self, request: Request) {
        match request {
            Request::Window(hwnd, reply) => {
                let element = self.window(hwnd).map(|e| self.keep(e));
                let _ = reply.send(element);
            }
            Request::Read(id, reply) => {
                let _ = reply.send(self.read(id));
            }
            Request::Children(id, reply) => {
                let known = self.children.get(&id).cloned();
                let children = known.or_else(|| self.read(id).and(self.children.get(&id).cloned()));
                let _ = reply.send(children.unwrap_or_default());
            }
            Request::Watch(hwnd, wanted, reply) => {
                let took = self.window(hwnd).map_or(HandlerSet::EMPTY, |element| {
                    self.listeners.add(&self.client, hwnd, &element, wanted)
                });
                let _ = reply.send(took);
            }
            Request::Unwatch(hwnd) => self.listeners.remove(&self.client, hwnd),
        }
    }

    fn window(&self, hwnd: u32) -> Option<UIElement> {
        let handle = Handle::from(isize::try_from(hwnd).ok()?);
        self.client.element_from_handle(handle).ok()
    }

    fn keep(&mut self, element: UIElement) -> Element {
        let id = self.next;
        self.next += 1;
        self.elements.insert(id, element);
        while self.elements.len() > RETAINED_OBJECTS {
            if let Some((oldest, _)) = self.elements.pop_first() {
                self.children.remove(&oldest);
            }
        }
        id
    }

    /// ONE `BuildUpdatedCache`: the node's properties and its children, which are kept so the
    /// walk's children call costs no second request.
    fn read(&mut self, id: Element) -> Option<Props> {
        let cached = self
            .elements
            .get(&id)?
            .build_updated_cache(&self.cache)
            .ok()?;
        let children: Vec<UIElement> = cached.get_cached_children().unwrap_or_default();
        let ids: Vec<Element> = children.into_iter().map(|c| self.keep(c)).collect();
        let props = cached::props(&cached, u32::try_from(ids.len()).unwrap_or(u32::MAX));
        self.children.insert(id, ids);
        Some(props)
    }
}
