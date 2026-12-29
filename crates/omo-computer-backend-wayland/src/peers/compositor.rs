//! A Wayland compositor without a screen: it lists displays, places layer surfaces and keeps what
//! they show.

mod picture;
mod wire;

use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Arc;
use std::thread::JoinHandle;

use rustix::event::{eventfd, poll, EventfdFlags, PollFd, PollFlags};
use wayland_protocols::xdg::xdg_output::zv1::server::zxdg_output_manager_v1::{
    self, ZxdgOutputManagerV1,
};
use wayland_protocols::xdg::xdg_output::zv1::server::zxdg_output_v1::{self, ZxdgOutputV1};
use wayland_protocols_wlr::layer_shell::v1::server::zwlr_layer_shell_v1::{
    self, Layer, ZwlrLayerShellV1,
};
use wayland_protocols_wlr::layer_shell::v1::server::zwlr_layer_surface_v1::{
    self, Anchor, KeyboardInteractivity, ZwlrLayerSurfaceV1,
};
use wayland_server::protocol::{wl_buffer, wl_compositor, wl_output, wl_shm, wl_surface};
use wayland_server::{Display, Resource};

use self::picture::Picture;
use self::wire::{describe_logical, ClientData};
use super::Watched;
use wayland_protocols_wlr::virtual_pointer::v1::server::{
    zwlr_virtual_pointer_manager_v1::{self, ZwlrVirtualPointerManagerV1},
    zwlr_virtual_pointer_v1::{self, ZwlrVirtualPointerV1},
};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Screen {
    pub name: &'static str,
    /// In device pixels.
    pub mode: (i32, i32),
    /// In logical points.
    pub place: (i32, i32),
    pub size: (i32, i32),
}

/// One layer surface as the client asked for it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Mark {
    pub id: u32,
    pub screen: String,
    pub overlay: bool,
    pub anchor: u32,
    pub size: (u32, u32),
    pub exclusive: i32,
    pub takes_keys: bool,
    /// The client gave it an input region with nothing in it.
    pub click_through: bool,
    /// `0xAARRGGBB` when every pixel is that.
    pub pixels: Option<u32>,
}

#[derive(Debug, PartialEq)]
pub enum Input {
    Move(u32, u32, u32, u32),
    Button(u32, u32),
    Axis(u32, f64),
    Frame,
    Destroy,
}

#[derive(Default)]
pub struct Glass {
    pub input: Vec<Input>,
    pub marks: Vec<Mark>,
    /// The most marks there ever were at once.
    pub most: usize,
    /// How often the last mark went away.
    pub cleared: usize,
    /// The compositor never says that a surface came onto a display.
    pub never_shows: bool,
}

enum Command {
    Resize(Screen),
    CloseMarks,
    Quit,
}

pub struct Compositor {
    pub glass: Arc<Watched<Glass>>,
    commands: Sender<Command>,
    wake: Arc<OwnedFd>,
    thread: Option<JoinHandle<()>>,
}

struct State {
    screens: Vec<Screen>,
    outputs: Vec<(wl_output::WlOutput, usize)>,
    logical: Vec<(ZxdgOutputV1, usize)>,
    surfaces: Vec<Surface>,
    glass: Arc<Watched<Glass>>,
}

struct Surface {
    handle: wl_surface::WlSurface,
    role: Option<ZwlrLayerSurfaceV1>,
    output: Option<wl_output::WlOutput>,
    buffer: Option<wl_buffer::WlBuffer>,
    mark: Mark,
}

impl Compositor {
    /// Serves `socket`; `layers` says whether programs may put surfaces above the windows.
    pub fn start(socket: UnixStream, screens: Vec<Screen>, layers: bool) -> Self {
        let glass = Arc::new(Watched::default());
        let (commands, inbox) = channel();
        let wake = eventfd(0, EventfdFlags::CLOEXEC | EventfdFlags::NONBLOCK).expect("eventfd");
        let wake = Arc::new(wake);
        let (shown, woken) = (Arc::clone(&glass), Arc::clone(&wake));
        let thread =
            std::thread::spawn(move || run(socket, screens, layers, shown, &inbox, &woken));
        Self {
            glass,
            commands,
            wake,
            thread: Some(thread),
        }
    }

    fn command(&self, command: Command) {
        let _ = self.commands.send(command);
        let _ = rustix::io::write(&self.wake, &1_u64.to_ne_bytes());
    }

    /// Changes the display named like `screen`.
    pub fn resize(&self, screen: Screen) {
        self.command(Command::Resize(screen));
    }

    pub fn close_marks(&self) {
        self.command(Command::CloseMarks);
    }
}

impl Drop for Compositor {
    fn drop(&mut self) {
        self.command(Command::Quit);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run(
    socket: UnixStream,
    screens: Vec<Screen>,
    layers: bool,
    glass: Arc<Watched<Glass>>,
    inbox: &Receiver<Command>,
    wake: &OwnedFd,
) {
    let mut display = Display::<State>::new().expect("display");
    let handle = display.handle();
    handle.create_global::<State, wl_compositor::WlCompositor, ()>(4, ());
    handle.create_global::<State, wl_shm::WlShm, ()>(1, ());
    handle.create_global::<State, ZxdgOutputManagerV1, ()>(3, ());
    handle.create_global::<State, ZwlrVirtualPointerManagerV1, ()>(1, ());
    if layers {
        handle.create_global::<State, ZwlrLayerShellV1, ()>(4, ());
    }
    for index in 0..screens.len() {
        handle.create_global::<State, wl_output::WlOutput, usize>(4, index);
    }
    let client = Arc::new(ClientData);
    display
        .handle()
        .insert_client(socket, client)
        .expect("client");
    let mut state = State {
        screens,
        outputs: Vec::new(),
        logical: Vec::new(),
        surfaces: Vec::new(),
        glass,
    };
    loop {
        for command in inbox.try_iter() {
            match command {
                Command::Resize(screen) => state.resize(screen),
                Command::CloseMarks => state.close_marks(),
                Command::Quit => return,
            }
        }
        display.flush_clients().expect("flush");
        {
            let socket = display.backend().poll_fd();
            let mut fds = [
                PollFd::new(&socket, PollFlags::IN),
                PollFd::new(wake, PollFlags::IN),
            ];
            let _ = poll(&mut fds, None);
        }
        let _ = rustix::io::read(wake, &mut [0_u8; 8]);
        display.dispatch_clients(&mut state).expect("dispatch");
    }
}

impl State {
    fn describe(&self, output: &wl_output::WlOutput, index: usize) {
        let screen = self.screens[index];
        let (subpixel, transform) = (wl_output::Subpixel::Unknown, wl_output::Transform::Normal);
        let (x, y) = screen.place;
        let (make, model) = (String::new(), String::new());
        output.geometry(x, y, 0, 0, subpixel, make, model, transform);
        output.mode(wl_output::Mode::Current, screen.mode.0, screen.mode.1, 0);
        output.name(screen.name.to_owned());
        for (logical, _) in self.logical.iter().filter(|(_, of)| *of == index) {
            describe_logical(logical, screen);
        }
        output.done();
    }

    fn resize(&mut self, screen: Screen) {
        let named = |known: &Screen| known.name == screen.name;
        let index = self.screens.iter().position(named).expect("a display");
        self.screens[index] = screen;
        for (output, _) in self.outputs.iter().filter(|(_, of)| *of == index) {
            self.describe(output, index);
        }
    }

    fn close_marks(&self) {
        for role in self.surfaces.iter().filter_map(|s| s.role.as_ref()) {
            role.closed();
        }
    }

    fn surface(&mut self, handle: &wl_surface::WlSurface) -> &mut Surface {
        let mut surfaces = self.surfaces.iter_mut();
        surfaces.find(|s| s.handle == *handle).expect("a surface")
    }

    fn of_role(&mut self, role: &ZwlrLayerSurfaceV1) -> &mut Surface {
        let mut surfaces = self.surfaces.iter_mut();
        surfaces
            .find(|s| s.role.as_ref() == Some(role))
            .expect("a layer surface")
    }

    fn commit(&mut self, handle: &wl_surface::WlSurface) {
        let screens = self.screens.clone();
        let index = {
            let output = self.surface(handle).output.clone();
            let mut outputs = self.outputs.iter();
            outputs
                .find(|(o, _)| Some(o) == output.as_ref())
                .map(|(_, i)| *i)
        };
        let glass = Arc::clone(&self.glass);
        let surface = self.surface(handle);
        let (Some(role), Some(index)) = (&surface.role, index) else {
            return;
        };
        let Some(buffer) = surface.buffer.take() else {
            // The first commit asks for a size: 0 means as long as the edge.
            let of = |asked: u32, whole: i32| {
                if asked == 0 {
                    whole.unsigned_abs()
                } else {
                    asked
                }
            };
            let (width, height) = surface.mark.size;
            let whole = screens[index].size;
            role.configure(1, of(width, whole.0), of(height, whole.1));
            return;
        };
        let shown = buffer.data::<Picture>().expect("a shared buffer");
        surface.mark.size = shown.size;
        surface.mark.pixels = shown.one_colour();
        surface.mark.screen = screens[index].name.to_owned();
        let mark = surface.mark.clone();
        let shows = glass.change(|glass| {
            glass.marks.push(mark);
            glass.most = glass.most.max(glass.marks.len());
            !glass.never_shows
        });
        if let (true, Some(output)) = (shows, &surface.output) {
            handle.enter(output);
        }
        buffer.release();
    }

    fn remove(&mut self, handle: &wl_surface::WlSurface) {
        let id = handle.id().protocol_id();
        self.surfaces.retain(|surface| surface.handle != *handle);
        self.glass.change(|glass| {
            let before = glass.marks.len();
            glass.marks.retain(|mark| mark.id != id);
            glass.cleared += usize::from(before > 0 && glass.marks.is_empty());
        });
    }
}
