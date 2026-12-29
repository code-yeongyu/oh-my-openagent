//! What the compositor said, and the border as far as it got.

use omo_computer_core::results::DisplayInfo;
use wayland_client::protocol::wl_buffer::{self, WlBuffer};
use wayland_client::protocol::wl_compositor::WlCompositor;
use wayland_client::protocol::wl_output::{self, WlOutput};
use wayland_client::protocol::wl_region::WlRegion;
use wayland_client::protocol::wl_registry::{self, WlRegistry};
use wayland_client::protocol::wl_shm::WlShm;
use wayland_client::protocol::wl_shm_pool::WlShmPool;
use wayland_client::protocol::wl_surface::{self, WlSurface};
use wayland_client::{delegate_noop, Connection, Dispatch, Proxy, QueueHandle};
use wayland_protocols::xdg::xdg_output::zv1::client::zxdg_output_manager_v1::ZxdgOutputManagerV1;
use wayland_protocols::xdg::xdg_output::zv1::client::zxdg_output_v1::{self, ZxdgOutputV1};
use wayland_protocols_wlr::layer_shell::v1::client::zwlr_layer_shell_v1::ZwlrLayerShellV1;
use wayland_protocols_wlr::layer_shell::v1::client::zwlr_layer_surface_v1::{
    self, ZwlrLayerSurfaceV1,
};

use super::outputs::Output;
use super::strip::{Stage, Strip, Tools, EDGES};
use super::Pointer;
use wayland_protocols_wlr::virtual_pointer::v1::client::{
    zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1,
    zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1,
};

pub struct State {
    queue: QueueHandle<Self>,
    native: bool,
    pub pointer: Option<Pointer>,
    pub keyboard: bool,
    compositor: Option<WlCompositor>,
    shm: Option<WlShm>,
    layers: Option<ZwlrLayerShellV1>,
    logical: Option<ZxdgOutputManagerV1>,
    outputs: Vec<Output>,
    layout: Vec<DisplayInfo>,
    changed: bool,
    strips: Vec<Strip>,
}

impl State {
    pub fn new(connection: &Connection, queue: &QueueHandle<Self>, native: bool) -> Self {
        connection.display().get_registry(queue, ());
        Self {
            queue: queue.clone(),
            native,
            pointer: None,
            keyboard: false,
            compositor: None,
            shm: None,
            layers: None,
            logical: None,
            outputs: Vec::new(),
            layout: Vec::new(),
            changed: false,
            strips: Vec::new(),
        }
    }

    /// Asks for the logical place of every display it was not asked for yet.
    pub fn describe_outputs(&mut self) {
        let Some(manager) = &self.logical else { return };
        for output in &mut self.outputs {
            if output.logical.is_none() {
                let id = output.global;
                output.logical = Some(manager.get_xdg_output(&output.handle, &self.queue, id));
            }
        }
    }

    pub fn layout(&self) -> &[DisplayInfo] {
        &self.layout
    }

    pub fn take_layout_change(&mut self) -> bool {
        std::mem::take(&mut self.changed)
    }

    fn relayout(&mut self) {
        let now: Vec<_> = self.outputs.iter().filter_map(Output::info).collect();
        self.changed |= now != self.layout;
        self.layout = now;
    }

    fn tools(&self) -> Option<Tools> {
        Some(Tools {
            compositor: self.compositor.clone()?,
            shm: self.shm.clone()?,
            layers: self.layers.clone()?,
        })
    }

    pub fn can_mark(&self) -> bool {
        self.tools().is_some()
    }

    /// Asks for the border on every display; `false` when there is nowhere to put one.
    pub fn raise(&mut self) -> bool {
        let Some(tools) = self.tools() else {
            return false;
        };
        for output in &self.outputs {
            for edge in EDGES {
                let strip = Strip::new(&tools, &output.handle, edge, &self.queue);
                self.strips.push(strip);
            }
        }
        !self.strips.is_empty()
    }

    pub fn lower(&mut self) {
        self.strips.drain(..).for_each(Strip::destroy);
    }

    /// The compositor is gone.
    pub fn forget(&mut self) {
        self.strips.clear();
        self.outputs.clear();
        self.relayout();
    }

    pub fn is_marked(&self) -> bool {
        !self.strips.is_empty()
    }

    pub fn is_up(&self) -> bool {
        self.is_marked() && self.strips.iter().all(|strip| strip.stage == Stage::Shown)
    }

    pub fn lost_a_strip(&self) -> bool {
        let mut strips = self.strips.iter();
        strips.any(|strip| strip.stage == Stage::Closed)
    }
}

impl Dispatch<WlRegistry, ()> for State {
    fn event(
        state: &mut Self,
        registry: &WlRegistry,
        event: wl_registry::Event,
        (): &(),
        connection: &Connection,
        queue: &QueueHandle<Self>,
    ) {
        match event {
            wl_registry::Event::Global {
                name,
                interface,
                version,
            } => {
                if state.native && interface == ZwlrVirtualPointerManagerV1::interface().name {
                    let manager: ZwlrVirtualPointerManagerV1 = registry.bind(name, 1, queue, ());
                    let device = manager.create_virtual_pointer(None, queue, ());
                    state.pointer = Some(Pointer::new(device, connection.clone()));
                    manager.destroy();
                } else if state.native && interface == "zwp_virtual_keyboard_manager_v1" {
                    state.keyboard = true;
                } else if interface == WlOutput::interface().name {
                    let output = registry.bind(name, version.min(4), queue, name);
                    state.outputs.push(Output::new(name, output));
                    state.describe_outputs();
                } else if interface == WlCompositor::interface().name {
                    state.compositor = Some(registry.bind(name, version.min(4), queue, ()));
                } else if interface == WlShm::interface().name {
                    state.shm = Some(registry.bind(name, 1, queue, ()));
                } else if interface == ZwlrLayerShellV1::interface().name {
                    state.layers = Some(registry.bind(name, version.min(4), queue, ()));
                } else if interface == ZxdgOutputManagerV1::interface().name {
                    state.logical = Some(registry.bind(name, version.min(3), queue, ()));
                }
            }
            wl_registry::Event::GlobalRemove { name } => {
                state.outputs.retain(|output| output.global != name);
                state.relayout();
            }
            _ => {}
        }
    }
}

impl Dispatch<WlOutput, u32> for State {
    fn event(
        state: &mut Self,
        _: &WlOutput,
        event: wl_output::Event,
        global: &u32,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let mut outputs = state.outputs.iter_mut();
        let output = outputs.find(|output| output.global == *global);
        if output.is_some_and(|output| output.read(event)) {
            state.relayout();
        }
    }
}

impl Dispatch<ZxdgOutputV1, u32> for State {
    fn event(
        state: &mut Self,
        _: &ZxdgOutputV1,
        event: zxdg_output_v1::Event,
        global: &u32,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        // The change counts when the display itself says its description is complete.
        let mut outputs = state.outputs.iter_mut();
        if let Some(output) = outputs.find(|output| output.global == *global) {
            output.read_logical(&event);
        }
    }
}

impl Dispatch<ZwlrLayerSurfaceV1, ()> for State {
    fn event(
        state: &mut Self,
        role: &ZwlrLayerSurfaceV1,
        event: zwlr_layer_surface_v1::Event,
        (): &(),
        _: &Connection,
        queue: &QueueHandle<Self>,
    ) {
        let tools = state.tools();
        let Some(strip) = state.strips.iter_mut().find(|strip| strip.role == *role) else {
            return;
        };
        match event {
            zwlr_layer_surface_v1::Event::Configure {
                serial,
                width,
                height,
            } => {
                role.ack_configure(serial);
                if let Some(tools) = tools {
                    strip.draw(&tools, (width, height), queue);
                }
            }
            zwlr_layer_surface_v1::Event::Closed => strip.stage = Stage::Closed,
            _ => {}
        }
    }
}

impl Dispatch<WlSurface, ()> for State {
    fn event(
        state: &mut Self,
        surface: &WlSurface,
        event: wl_surface::Event,
        (): &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let mut strips = state.strips.iter_mut();
        let strip = strips.find(|strip| strip.surface == *surface);
        if let (Some(strip), wl_surface::Event::Enter { .. }) = (strip, event) {
            if strip.stage == Stage::Drawn {
                strip.stage = Stage::Shown;
            }
        }
    }
}

impl Dispatch<WlBuffer, ()> for State {
    fn event(
        _: &mut Self,
        buffer: &WlBuffer,
        event: wl_buffer::Event,
        (): &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if matches!(event, wl_buffer::Event::Release) {
            buffer.destroy();
        }
    }
}

delegate_noop!(State: ignore ZwlrVirtualPointerManagerV1);
delegate_noop!(State: ignore ZwlrVirtualPointerV1);
delegate_noop!(State: ignore WlCompositor);
delegate_noop!(State: ignore WlRegion);
delegate_noop!(State: ignore WlShm);
delegate_noop!(State: ignore WlShmPool);
delegate_noop!(State: ignore ZwlrLayerShellV1);
delegate_noop!(State: ignore ZxdgOutputManagerV1);
