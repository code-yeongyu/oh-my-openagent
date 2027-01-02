//! The scripted AX server's calls.

use omo_computer_core::ax::Slice;

use super::fake::FakeAx;
use crate::ax::seam::{
    Attributes, AxServer, AxStatus, AxValue, Element, Listed, Notified, RemoteToken, WindowOwner,
};

impl AxServer for FakeAx {
    fn now_ms(&self) -> u64 {
        self.now
    }

    fn is_interrupted(&self) -> bool {
        self.ended_at.is_some_and(|at| at <= self.now)
    }

    fn window_owner(&mut self, number: u32) -> Option<WindowOwner> {
        self.windows.get(&number).map(|(o, _)| o.clone())
    }

    fn window(&mut self, pid: u32, number: u32, _slice_ms: u64) -> Listed {
        self.listed.unwrap_or_else(|| {
            self.windows
                .get(&number)
                .filter(|(o, _)| o.pid == pid)
                .map_or(Listed::Absent, |(_, e)| Listed::Found(*e))
        })
    }

    fn app(&mut self, pid: u32) -> Option<Element> {
        self.apps.get(&pid).copied()
    }

    fn menu_bar(&mut self, pid: u32) -> Option<Element> {
        self.menu_bars.get(&pid).copied()
    }

    fn focused(&mut self, _pid: u32, _slice_ms: u64) -> Option<Element> {
        self.page_focus
    }

    fn read(&mut self, element: Element, _slice_ms: u64) -> Slice<Option<Attributes>> {
        self.now += self.read_cost_ms;
        self.arrive();
        self.popup_settles();
        *self.reads.entry(element).or_default() += 1;
        if self.gone.contains(&element) {
            return Slice::Read(None);
        }
        if self.hung.contains(&element) {
            return Slice::Hung;
        }
        Slice::Read(self.nodes.get(&element).map(|(a, c)| Attributes {
            child_count: u32::try_from(c.len()).unwrap_or(u32::MAX),
            focused: self.page_focus.map_or(a.focused, |f| Some(f == element)),
            ..a.clone()
        }))
    }

    fn actions(&mut self, element: Element, _slice_ms: u64) -> Slice<Vec<String>> {
        self.action_reads += 1;
        Slice::Read(self.action_names.get(&element).cloned().unwrap_or_default())
    }

    fn children(
        &mut self,
        element: Element,
        from: u32,
        count: u32,
        _slice_ms: u64,
    ) -> Slice<Vec<Element>> {
        let children = self
            .nodes
            .get(&element)
            .map(|(_, c)| c.clone())
            .unwrap_or_default();
        Slice::Read(
            children
                .into_iter()
                .skip(from as usize)
                .take(count as usize)
                .collect(),
        )
    }

    fn poke_role(&mut self, _app: Element) {
        self.pokes += 1;
        if let Some(poke) = self.on_poke.take() {
            self.schedule(poke);
        }
    }

    fn observe(&mut self, pid: u32) -> bool {
        self.observed.push(pid);
        if self.refuse_observe > 0 {
            self.refuse_observe -= 1;
            return false;
        }
        true
    }

    fn wait_notification(&mut self, until_ms: u64) -> Option<Notified> {
        self.waits += 1;
        match self.queue.front() {
            Some((at, _)) if *at <= until_ms => {
                let (at, event) = self.queue.pop_front()?;
                self.now = self.now.max(at);
                Some(event)
            }
            _ => {
                self.now = self.now.max(until_ms);
                None
            }
        }
    }

    fn perform(&mut self, element: Element, action: &str) -> AxStatus {
        if self.gone.contains(&element) {
            return AxStatus::Gone;
        }
        if self
            .unsupported
            .iter()
            .any(|(e, a)| *e == element && a == action)
        {
            return AxStatus::Unsupported;
        }
        self.performed.push((element, action.to_owned()));
        self.popup_acted(element, action);
        if self.failing.contains(&element) {
            return AxStatus::Failed;
        }
        self.answer(element)
    }

    fn set(&mut self, element: Element, attribute: &str, value: AxValue) -> AxStatus {
        if let Some(field) = self.focus_moves_to.take() {
            self.page_focus = Some(field);
        }
        let to = self.page_focus.unwrap_or(element);
        if let (AxValue::Text(text), Some((attributes, _))) = (&value, self.nodes.get_mut(&to)) {
            if attribute == "AXValue" {
                attributes.value = Some(self.reformatted.take().unwrap_or_else(|| text.clone()));
            }
        }
        if attribute == "AXManualAccessibility" {
            if let Some(arrival) = self.on_manual.take() {
                self.schedule(arrival);
            }
        }
        self.writes.push((element, attribute.to_owned(), value));
        self.answer(element)
    }

    fn is_in_page(&mut self, _element: Element, _slice_ms: u64) -> Option<bool> {
        (!self.is_chain_unread).then_some(self.page_focus.is_some())
    }

    fn process_of_bundle(&mut self, bundle: &str) -> Option<u32> {
        self.bundles.get(bundle).copied()
    }

    fn is_electron(&mut self, pid: u32) -> bool {
        self.electron.contains(&pid)
    }

    fn remote_token(&mut self) -> Option<&mut dyn RemoteToken> {
        if self.token.is_some() {
            Some(self)
        } else {
            None
        }
    }
}

impl RemoteToken for FakeAx {
    fn token(&mut self, element: Element) -> Option<Vec<u8>> {
        self.token.as_mut()?.calls += 1;
        Some(element.to_le_bytes().to_vec())
    }

    fn resolve(&mut self, token: &[u8]) -> Option<Element> {
        let route = self.token.as_mut()?;
        route.calls += 1;
        match route.elements.get(token) {
            Some((_, element)) => Some(*element),
            None => Some(Element::from_le_bytes(token.try_into().ok()?)),
        }
    }

    fn window_number(&mut self, token: &[u8], slice_ms: u64) -> Slice<Option<u32>> {
        let Some(route) = self.token.as_mut() else {
            return Slice::Read(None);
        };
        route.calls += 1;
        route.slices.push(slice_ms);
        self.now += route.cost_ms.min(slice_ms);
        if route.cost_ms > slice_ms {
            return Slice::Hung;
        }
        Slice::Read(route.elements.get(token).map(|(window, _)| *window))
    }

    fn role(&mut self, token: &[u8], _slice_ms: u64) -> Slice<Option<String>> {
        let element = self.token.as_ref().and_then(|t| t.elements.get(token));
        let node = element.and_then(|(_, e)| self.nodes.get(e));
        Slice::Read(node.map(|(attributes, _)| attributes.role.clone()))
    }
}
