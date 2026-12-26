//! One edge of the border: a solid strip above every window that takes no input and no space.

use std::fs::File;
use std::io::Write;
use std::os::fd::AsFd;

use wayland_client::protocol::wl_compositor::WlCompositor;
use wayland_client::protocol::wl_output::WlOutput;
use wayland_client::protocol::wl_shm::{Format, WlShm};
use wayland_client::protocol::wl_surface::WlSurface;
use wayland_client::QueueHandle;
use wayland_protocols_wlr::layer_shell::v1::client::zwlr_layer_shell_v1::{
    Layer, ZwlrLayerShellV1,
};
use wayland_protocols_wlr::layer_shell::v1::client::zwlr_layer_surface_v1::{
    Anchor, KeyboardInteractivity, ZwlrLayerSurfaceV1,
};

use super::state::State;

/// `0xRRGGBB` of the border.
pub const COLOUR: u32 = 0x15_5d_fc;
/// In logical points.
const THICKNESS: u32 = 4;
/// The compositor's name for the border, which its own rules can match.
const NAMESPACE: &str = "omo-computer-presence";

/// Every edge, with the two it runs between.
pub const EDGES: [Anchor; 4] = [
    Anchor::Top.union(Anchor::Left).union(Anchor::Right),
    Anchor::Bottom.union(Anchor::Left).union(Anchor::Right),
    Anchor::Left.union(Anchor::Top).union(Anchor::Bottom),
    Anchor::Right.union(Anchor::Top).union(Anchor::Bottom),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Asked,
    Drawn,
    /// The compositor put it on a display.
    Shown,
    /// The compositor took it away.
    Closed,
}

pub struct Strip {
    pub surface: WlSurface,
    pub role: ZwlrLayerSurfaceV1,
    pub stage: Stage,
}

/// What a strip is made with.
pub struct Tools {
    pub compositor: WlCompositor,
    pub shm: WlShm,
    pub layers: ZwlrLayerShellV1,
}

impl Strip {
    pub fn new(tools: &Tools, output: &WlOutput, edge: Anchor, queue: &QueueHandle<State>) -> Self {
        let surface = tools.compositor.create_surface(queue, ());
        let role = tools.layers.get_layer_surface(
            &surface,
            Some(output),
            Layer::Overlay,
            NAMESPACE.to_owned(),
            queue,
            (),
        );
        let lies = edge.contains(Anchor::Left.union(Anchor::Right));
        let (width, height) = if lies { (0, THICKNESS) } else { (THICKNESS, 0) };
        role.set_size(width, height);
        role.set_anchor(edge);
        // Over panels too, and without making room for itself.
        role.set_exclusive_zone(-1);
        role.set_keyboard_interactivity(KeyboardInteractivity::None);
        // An empty region: every click goes to what is under the border.
        let nothing = tools.compositor.create_region(queue, ());
        surface.set_input_region(Some(&nothing));
        nothing.destroy();
        surface.commit();
        Self {
            surface,
            role,
            stage: Stage::Asked,
        }
    }

    /// Fills the strip at the size the compositor chose.
    pub fn draw(&mut self, tools: &Tools, size: (u32, u32), queue: &QueueHandle<State>) {
        if self.stage != Stage::Asked {
            return;
        }
        self.stage = match solid(tools, size, queue) {
            Some(buffer) => {
                self.surface.attach(Some(&buffer), 0, 0);
                self.surface.damage(0, 0, i32::MAX, i32::MAX);
                self.surface.commit();
                Stage::Drawn
            }
            None => Stage::Closed,
        };
    }

    pub fn destroy(self) {
        self.role.destroy();
        self.surface.destroy();
    }
}

fn solid(
    tools: &Tools,
    (width, height): (u32, u32),
    queue: &QueueHandle<State>,
) -> Option<wayland_client::protocol::wl_buffer::WlBuffer> {
    let pixels = usize::try_from(width.checked_mul(height)?).ok()?;
    let bytes = i32::try_from(pixels.checked_mul(4)?).ok()?;
    if bytes == 0 {
        return None;
    }
    let flags = rustix::fs::MemfdFlags::CLOEXEC;
    let mut memory = File::from(rustix::fs::memfd_create("omo-computer-border", flags).ok()?);
    memory
        .write_all(&(0xff00_0000 | COLOUR).to_ne_bytes().repeat(pixels))
        .ok()?;
    let (width, height) = (i32::try_from(width).ok()?, i32::try_from(height).ok()?);
    let pool = tools.shm.create_pool(memory.as_fd(), bytes, queue, ());
    let buffer = pool.create_buffer(0, width, height, width * 4, Format::Argb8888, queue, ());
    pool.destroy();
    Some(buffer)
}
