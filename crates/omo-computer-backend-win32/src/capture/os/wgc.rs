//! `Windows.Graphics.Capture`: one still from a one-buffer frame pool. The pool's own event says
//! when the frame is there; the attempt closes its session and pool on every way out.

use std::sync::mpsc::{sync_channel, Receiver};
use std::time::{Duration, Instant};

use windows::core::{Interface, Result};
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{
    Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::{E_POINTER, HMODULE};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE, D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};

use crate::capture::types::{CaptureFault, RawFrame};
use crate::displays::PhysRect;

/// How long one capture waits for its frame.
const DEADLINE: Duration = Duration::from_millis(500);

pub(super) struct Device {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
}

impl Device {
    /// The GPU, or the software rasterizer on a machine without one.
    pub(super) fn create() -> std::result::Result<Self, CaptureFault> {
        Self::with_driver(D3D_DRIVER_TYPE_HARDWARE)
            .or_else(|_| Self::with_driver(D3D_DRIVER_TYPE_WARP))
            .map_err(|_| CaptureFault::ItemUnavailable)
    }

    fn with_driver(driver: D3D_DRIVER_TYPE) -> Result<Self> {
        let (mut device, mut context) = (None, None);
        // SAFETY: out-parameters only; BGRA support is what WGC surfaces need.
        unsafe {
            D3D11CreateDevice(
                None,
                driver,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&raw mut device),
                None,
                Some(&raw mut context),
            )?;
        }
        Ok(Self {
            device: device.ok_or(E_POINTER)?,
            context: context.ok_or(E_POINTER)?,
        })
    }

    fn winrt(&self) -> Result<IDirect3DDevice> {
        let dxgi: IDXGIDevice = self.device.cast()?;
        // SAFETY: `dxgi` is a live DXGI device.
        unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? }.cast()
    }
}

/// One capture in flight.
struct Attempt {
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    arrived: Receiver<()>,
}

impl Attempt {
    fn start(device: &Device, item: &GraphicsCaptureItem, cursor: bool) -> Result<Self> {
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &device.winrt()?,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            1,
            item.Size()?,
        )?;
        let session = pool.CreateCaptureSession(item)?;
        let (sender, arrived) = sync_channel(1);
        let attempt = Self {
            pool,
            session,
            arrived,
        };
        attempt
            .pool
            .FrameArrived(&TypedEventHandler::new(move |_, _| {
                // A full channel already holds the wake-up, and a closed one has no waiter.
                let _ = sender.try_send(());
                Ok(())
            }))?;
        attempt.session.SetIsCursorCaptureEnabled(cursor)?;
        attempt.session.StartCapture()?;
        Ok(attempt)
    }

    fn frame(&self) -> std::result::Result<Direct3D11CaptureFrame, CaptureFault> {
        let started = Instant::now();
        loop {
            self.arrived
                .recv_timeout(DEADLINE.saturating_sub(started.elapsed()))
                .map_err(|_| CaptureFault::Timeout)?;
            if let Ok(frame) = self.pool.TryGetNextFrame() {
                return Ok(frame);
            }
        }
    }
}

impl Drop for Attempt {
    fn drop(&mut self) {
        // Closing fails only when it is closed already.
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

/// One frame of `item`, whose top left corner is at `origin`'s.
pub(super) fn still(
    device: &Device,
    item: &GraphicsCaptureItem,
    origin: PhysRect,
    cursor: bool,
) -> std::result::Result<RawFrame, CaptureFault> {
    let attempt =
        Attempt::start(device, item, cursor).map_err(|_| CaptureFault::ItemUnavailable)?;
    let frame = attempt.frame()?;
    let pixels = read(device, &frame).map_err(|_| CaptureFault::NullFrame)?;
    let size = |pixels: u32| i32::try_from(pixels).map_err(|_| CaptureFault::NullFrame);
    Ok(RawFrame {
        origin: PhysRect {
            width: size(pixels.width)?,
            height: size(pixels.height)?,
            ..origin
        },
        width: pixels.width,
        height: pixels.height,
        bgra: pixels.bgra,
    })
}

struct Pixels {
    width: u32,
    height: u32,
    bgra: Vec<u8>,
}

/// Copies the frame through a CPU-readable texture. A window that shrank after the pool was sized
/// fills only `ContentSize` of the texture.
fn read(device: &Device, frame: &Direct3D11CaptureFrame) -> Result<Pixels> {
    let access: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
    // SAFETY: the surface of a capture frame is an ID3D11Texture2D.
    let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    // SAFETY: an out-parameter.
    unsafe { texture.GetDesc(&raw mut desc) };
    let content = frame.ContentSize()?;
    let width = desc.Width.min(u32::try_from(content.Width).unwrap_or(0));
    let height = desc.Height.min(u32::try_from(content.Height).unwrap_or(0));
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0.cast_unsigned();
    desc.MiscFlags = 0;
    let mut staging = None;
    // SAFETY: `desc` describes a staging texture; `staging` is an out-parameter.
    unsafe {
        device
            .device
            .CreateTexture2D(&raw const desc, None, Some(&raw mut staging))?;
    }
    let staging: ID3D11Texture2D = staging.ok_or(E_POINTER)?;
    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
    // SAFETY: both textures belong to this device and share a size and a format; the staging one
    // allows CPU reads.
    unsafe {
        device.context.CopyResource(&staging, &texture);
        device
            .context
            .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&raw mut mapped))?;
    }
    let row = width as usize * 4;
    let mut bgra = Vec::with_capacity(row * height as usize);
    for y in 0..height as usize {
        // SAFETY: the mapping covers `RowPitch * desc.Height` bytes until Unmap, `y` is below
        // `desc.Height`, and `row` is at most `RowPitch`.
        bgra.extend_from_slice(unsafe {
            let start = mapped.pData.cast::<u8>().add(y * mapped.RowPitch as usize);
            std::slice::from_raw_parts(start, row)
        });
    }
    // SAFETY: mapped above; no slice into it is left.
    unsafe { device.context.Unmap(&staging, 0) };
    Ok(Pixels {
        width,
        height,
        bgra,
    })
}
