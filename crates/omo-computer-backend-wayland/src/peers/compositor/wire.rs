//! The protocol requests, each turned into the state the tests read.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use wayland_server::protocol::{
    wl_buffer, wl_compositor, wl_output, wl_region, wl_shm, wl_shm_pool, wl_surface,
};
use wayland_server::{
    Client, DataInit, Dispatch, DisplayHandle, GlobalDispatch, New, Resource, WEnum,
};

use super::*;

macro_rules! global {
    ($interface:ty) => {
        impl GlobalDispatch<$interface, ()> for State {
            fn bind(
                _: &mut Self,
                _: &DisplayHandle,
                _: &Client,
                new: New<$interface>,
                (): &(),
                init: &mut DataInit<'_, Self>,
            ) {
                init.init(new, ());
            }
        }
    };
}
global!(wl_compositor::WlCompositor);
global!(ZxdgOutputManagerV1);
global!(ZwlrLayerShellV1);
global!(ZwlrVirtualPointerManagerV1);

impl GlobalDispatch<wl_shm::WlShm, ()> for State {
    fn bind(
        _: &mut Self,
        _: &DisplayHandle,
        _: &Client,
        new: New<wl_shm::WlShm>,
        (): &(),
        init: &mut DataInit<'_, Self>,
    ) {
        let shm = init.init(new, ());
        shm.format(wl_shm::Format::Argb8888);
    }
}

impl GlobalDispatch<wl_output::WlOutput, usize> for State {
    fn bind(
        state: &mut Self,
        _: &DisplayHandle,
        _: &Client,
        new: New<wl_output::WlOutput>,
        index: &usize,
        init: &mut DataInit<'_, Self>,
    ) {
        let output = init.init(new, *index);
        state.describe(&output, *index);
        state.outputs.push((output, *index));
    }
}

macro_rules! requests {
    ($interface:ty, $data:ty, |$state:ident, $handle:ident, $request:ident, $kept:ident, $init:ident| $body:block) => {
        impl Dispatch<$interface, $data> for State {
            fn request(
                $state: &mut Self,
                _: &Client,
                $handle: &$interface,
                $request: <$interface as Resource>::Request,
                $kept: &$data,
                _: &DisplayHandle,
                $init: &mut DataInit<'_, Self>,
            ) $body
        }
    };
}

requests!(
    wl_compositor::WlCompositor,
    (),
    |state, _handle, request, _kept, init| {
        match request {
            wl_compositor::Request::CreateSurface { id } => {
                let handle = init.init(id, ());
                let mark = Mark {
                    id: handle.id().protocol_id(),
                    ..Mark::default()
                };
                state.surfaces.push(Surface {
                    handle,
                    role: None,
                    output: None,
                    buffer: None,
                    mark,
                });
            }
            wl_compositor::Request::CreateRegion { id } => {
                init.init(id, AtomicBool::new(true));
            }
            _ => {}
        }
    }
);

requests!(
    wl_region::WlRegion,
    AtomicBool,
    |_state, _handle, request, empty, _init| {
        if matches!(request, wl_region::Request::Add { .. }) {
            empty.store(false, Ordering::Relaxed);
        }
    }
);

requests!(
    wl_surface::WlSurface,
    (),
    |state, handle, request, _kept, _init| {
        match request {
            wl_surface::Request::Attach { buffer, .. } => state.surface(handle).buffer = buffer,
            wl_surface::Request::SetInputRegion { region } => {
                let empty = region.is_some_and(|region| {
                    let empty = region.data::<AtomicBool>().expect("kept");
                    empty.load(Ordering::Relaxed)
                });
                state.surface(handle).mark.click_through = empty;
            }
            wl_surface::Request::Commit => state.commit(handle),
            wl_surface::Request::Destroy => state.remove(handle),
            _ => {}
        }
    }
);

requests!(wl_shm::WlShm, (), |_state,
                              _handle,
                              request,
                              _kept,
                              init| {
    if let wl_shm::Request::CreatePool { id, fd, .. } = request {
        init.init(id, Arc::new(std::fs::File::from(fd)));
    }
});

requests!(
    wl_shm_pool::WlShmPool,
    Arc<std::fs::File>,
    |_state, _handle, request, memory, init| {
        if let wl_shm_pool::Request::CreateBuffer {
            id, width, height, ..
        } = request
        {
            let size = (width.unsigned_abs(), height.unsigned_abs());
            let memory = Arc::clone(memory);
            init.init(id, Picture { memory, size });
        }
    }
);

requests!(
    wl_buffer::WlBuffer,
    Picture,
    |_state, _handle, _request, _kept, _init| {}
);
requests!(
    wl_output::WlOutput,
    usize,
    |_state, _handle, _request, _kept, _init| {}
);
requests!(ZxdgOutputV1, (), |state, handle, request, _kept, _init| {
    if matches!(request, zxdg_output_v1::Request::Destroy) {
        state.logical.retain(|(known, _)| known != handle);
    }
});

requests!(
    ZxdgOutputManagerV1,
    (),
    |state, _handle, request, _kept, init| {
        if let zxdg_output_manager_v1::Request::GetXdgOutput { id, output } = request {
            let logical = init.init(id, ());
            let index = *output.data::<usize>().expect("a display");
            describe_logical(&logical, state.screens[index]);
            output.done();
            state.logical.push((logical, index));
        }
    }
);

requests!(
    ZwlrLayerShellV1,
    (),
    |state, _handle, request, _kept, init| {
        if let zwlr_layer_shell_v1::Request::GetLayerSurface {
            id,
            surface,
            output,
            layer,
            ..
        } = request
        {
            let role = init.init(id, ());
            let surface = state.surface(&surface);
            surface.role = Some(role);
            surface.output = output;
            surface.mark.overlay = layer == WEnum::Value(Layer::Overlay);
        }
    }
);

requests!(
    ZwlrLayerSurfaceV1,
    (),
    |state, handle, request, _kept, _init| {
        use zwlr_layer_surface_v1::Request;
        match request {
            Request::SetSize { width, height } => state.of_role(handle).mark.size = (width, height),
            Request::SetAnchor { anchor } => {
                let anchor = anchor.into_result().unwrap_or(Anchor::empty());
                state.of_role(handle).mark.anchor = anchor.bits();
            }
            Request::SetExclusiveZone { zone } => state.of_role(handle).mark.exclusive = zone,
            Request::SetKeyboardInteractivity {
                keyboard_interactivity,
            } => {
                let none = WEnum::Value(KeyboardInteractivity::None);
                state.of_role(handle).mark.takes_keys = keyboard_interactivity != none;
            }
            _ => {}
        }
    }
);

pub(super) fn describe_logical(logical: &ZxdgOutputV1, screen: Screen) {
    logical.logical_position(screen.place.0, screen.place.1);
    logical.logical_size(screen.size.0, screen.size.1);
}

pub(super) struct ClientData;

impl wayland_server::backend::ClientData for ClientData {}

requests!(
    ZwlrVirtualPointerManagerV1,
    (),
    |_state, _handle, request, _kept, init| {
        if let zwlr_virtual_pointer_manager_v1::Request::CreateVirtualPointer { id, .. } = request {
            init.init(id, ());
        }
    }
);
requests!(
    ZwlrVirtualPointerV1,
    (),
    |state, _handle, request, _kept, _init| {
        use zwlr_virtual_pointer_v1::Request;
        let event = match request {
            Request::MotionAbsolute {
                x,
                y,
                x_extent,
                y_extent,
                ..
            } => Input::Move(x, y, x_extent, y_extent),
            Request::Button { button, state, .. } => Input::Button(button, state.into()),
            Request::Axis { axis, value, .. } => Input::Axis(axis.into(), value),
            Request::Frame => Input::Frame,
            Request::Destroy => Input::Destroy,
            _ => panic!("unexpected pointer request"),
        };
        state.glass.change(|glass| glass.input.push(event));
    }
);
