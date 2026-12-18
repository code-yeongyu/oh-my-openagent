//! `WinUia`: the Windows accessibility backend over one UIA server. It implements the core
//! [`AxReader`] (one cached read per node, deadline-sliced children) and arms the settle watch
//! on every window it reads.

use std::collections::BTreeMap;

use omo_computer_core::ax::{AxHandle, AxReader, NodeRead, RootRead, Slice, WindowKey, SLICE_MS};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::EngineCode;

use super::node::node;
use super::seam::{Element, Owner, UiaServer};
use super::watch::Watch;

/// Children one children request asks for.
pub const CHILD_BATCH: u32 = 64;

#[derive(Debug, Clone, Copy)]
struct Retained {
    element: Element,
    hwnd: u32,
}

/// The Windows UIA backend.
pub struct WinUia<S> {
    pub(crate) server: S,
    pub(crate) watch: Watch,
    handles: BTreeMap<AxHandle, Retained>,
    next: u64,
}

impl<S: UiaServer> WinUia<S> {
    pub fn new(server: S) -> Self {
        Self {
            server,
            watch: Watch::default(),
            handles: BTreeMap::new(),
            next: 1,
        }
    }

    pub const fn server(&self) -> &S {
        &self.server
    }

    pub const fn server_mut(&mut self) -> &mut S {
        &mut self.server
    }

    /// Registers the handlers `hwnd` still needs; one that did not take is asked for again at
    /// the next read.
    pub(crate) fn ensure_watched(&mut self, hwnd: u32) {
        let wanted = self.watch.wanted(hwnd);
        if !wanted.is_empty() {
            let took = self.server.watch(hwnd, wanted);
            self.watch.took(hwnd, took);
        }
    }

    /// The HWND, owner and element of window `id`.
    pub(crate) fn window(&mut self, id: &str) -> BackendResult<(u32, Owner, Element)> {
        let not_found = Refusal::bare(EngineCode::WindowNotFound);
        let hwnd: u32 = id.parse().map_err(|_| not_found.clone())?;
        let owner = self.server.window_owner(hwnd).ok_or(not_found.clone())?;
        let element = self.server.window(hwnd).ok_or(not_found)?;
        Ok((hwnd, owner, element))
    }

    fn retain(&mut self, element: Element, hwnd: u32) -> AxHandle {
        let handle = AxHandle(self.next);
        self.next += 1;
        self.handles.insert(handle, Retained { element, hwnd });
        handle
    }
}

impl<S: UiaServer> AxReader for WinUia<S> {
    fn now_ms(&self) -> u64 {
        self.server.now_ms()
    }

    fn root(&mut self, window: &str) -> BackendResult<RootRead> {
        let (hwnd, owner, element) = self.window(window)?;
        self.ensure_watched(hwnd);
        let props = match self.server.read(element, SLICE_MS) {
            Slice::Read(Some(props)) => props,
            Slice::Read(None) => return Err(Refusal::bare(EngineCode::WindowNotFound)),
            Slice::Hung => return Err(Refusal::bare(EngineCode::AxFailed)),
        };
        let handle = self.retain(element, hwnd);
        Ok(RootRead {
            window: WindowKey {
                id: window.to_owned(),
                pid: owner.pid,
                process_start: owner.process_start,
            },
            app: owner.app,
            focused: props.focused.unwrap_or(false),
            node: node(handle, props),
        })
    }

    fn children(&mut self, parent: AxHandle, from: u32, slice_ms: u64) -> Slice<Vec<NodeRead>> {
        let Some(retained) = self.handles.get(&parent).copied() else {
            return Slice::Read(Vec::new());
        };
        let start = self.server.now_ms();
        let elements = match self
            .server
            .children(retained.element, from, CHILD_BATCH, slice_ms)
        {
            Slice::Hung => return Slice::Hung,
            Slice::Read(elements) => elements,
        };
        let mut out = Vec::with_capacity(elements.len());
        for element in elements {
            let left = slice_ms.saturating_sub(self.server.now_ms().saturating_sub(start));
            if left == 0 {
                break;
            }
            match self.server.read(element, left) {
                Slice::Read(Some(props)) => {
                    let handle = self.retain(element, retained.hwnd);
                    out.push(node(handle, props));
                }
                // A gone child or a hung control ends the batch; the walk records the cut.
                Slice::Read(None) => break,
                Slice::Hung if out.is_empty() => return Slice::Hung,
                Slice::Hung => break,
            }
        }
        Slice::Read(out)
    }

    fn node(&mut self, handle: AxHandle, slice_ms: u64) -> Slice<Option<NodeRead>> {
        let Some(retained) = self.handles.get(&handle).copied() else {
            return Slice::Read(None);
        };
        match self.server.read(retained.element, slice_ms) {
            Slice::Hung => Slice::Hung,
            Slice::Read(props) => Slice::Read(props.map(|p| node(handle, p))),
        }
    }
}
