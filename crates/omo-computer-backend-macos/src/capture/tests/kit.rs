//! A scripted macOS capture seam: windows, process starts, AX facts, displays, the SkyLight
//! route and the helper, each recording what it was asked.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use image::{ImageBuffer, ImageFormat, Rgba};
use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Rect;

use crate::capture::helper::{
    FilterKind, FrameSource, HelperFrame, HelperReply, HelperRequest, ShotTarget,
};
use crate::capture::placement::{ManagedDisplay, SpaceFault, SpaceReader};
use crate::capture::seam::{CaptureHelper, CaptureOs, SkylightCapture};
use crate::capture::types::{
    AxWindow, AxWindowFacts, CaptureFault, CgWindow, DisplayRecord, RawFrame,
};

pub const OWN_PID: u32 = 4242;

pub fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect {
        x,
        y,
        width,
        height,
    }
}

pub fn window(number: u32, pid: u32) -> CgWindow {
    CgWindow {
        number,
        pid,
        owner: format!("App{pid}"),
        title: format!("Window {number}"),
        bounds: rect(10.0, 10.0, 400.0, 300.0),
        layer: 0,
        on_screen: true,
    }
}

pub fn png(width: u32, height: u32, alpha: u8) -> Vec<u8> {
    let image = ImageBuffer::from_pixel(width, height, Rgba([200u8, 40, 40, alpha]));
    let mut bytes = std::io::Cursor::new(Vec::new());
    image.write_to(&mut bytes, ImageFormat::Png).expect("png");
    bytes.into_inner()
}

/// The helper fake: answers stills and stream frames, and records every request.
#[derive(Default)]
pub struct FakeHelper {
    pub requests: Vec<HelperRequest>,
    /// Display stills echo no exclusions (the helper could not remove them).
    pub drop_exclusions: bool,
    pub omit_exclusion: Option<u32>,
    /// Stills come back marked as stream frames.
    pub stills_from_stream: bool,
    pub frame: Option<(u32, u32)>,
}

impl FakeHelper {
    fn reply(
        id: u64,
        source: Option<FrameSource>,
        filter: Option<FilterKind>,
        png: Vec<u8>,
    ) -> HelperFrame {
        HelperFrame {
            reply: HelperReply {
                id,
                ok: true,
                error: None,
                source,
                filter,
                excluded: Vec::new(),
                png_bytes: png.len(),
            },
            png,
        }
    }

    pub fn stream_requests(&self) -> usize {
        self.requests
            .iter()
            .filter(|r| !matches!(r, HelperRequest::Screenshot { .. }))
            .count()
    }
}

impl CaptureHelper for FakeHelper {
    fn call(&mut self, request: &HelperRequest) -> Result<HelperFrame, CaptureFault> {
        self.requests.push(request.clone());
        let (w, h) = self.frame.unwrap_or((8, 4));
        Ok(match request {
            HelperRequest::Screenshot {
                id,
                target,
                exclude,
                ..
            } => {
                let source = Some(if self.stills_from_stream {
                    FrameSource::Stream
                } else {
                    FrameSource::Screenshot
                });
                let filter = Some(match target {
                    ShotTarget::Window { .. } => FilterKind::Window,
                    ShotTarget::Display { .. } => FilterKind::Display,
                });
                let mut frame = Self::reply(*id, source, filter, png(w, h, 255));
                if !self.drop_exclusions {
                    frame.reply.excluded = exclude
                        .iter()
                        .copied()
                        .filter(|number| Some(*number) != self.omit_exclusion)
                        .collect();
                }
                frame
            }
            HelperRequest::StreamFrame { id, .. } => Self::reply(
                *id,
                Some(FrameSource::Stream),
                Some(FilterKind::Window),
                png(w, h, 255),
            ),
            other => Self::reply(other.id(), None, None, Vec::new()),
        })
    }
}

/// The SkyLight fake: one pixel repeated, or a fault.
pub struct FakeSkylight {
    pub calls: u32,
    pub answer: Result<[u8; 4], CaptureFault>,
}

impl FakeSkylight {
    pub const OPAQUE: Self = Self::answering(Ok([10, 20, 30, 255]));
    pub const TRANSPARENT: Self = Self::answering(Ok([0, 0, 0, 0]));

    pub const fn answering(answer: Result<[u8; 4], CaptureFault>) -> Self {
        Self { calls: 0, answer }
    }
}

impl SkylightCapture for FakeSkylight {
    fn capture_window(&mut self, _number: u32) -> Result<RawFrame, CaptureFault> {
        self.calls += 1;
        self.answer.map(|pixel| RawFrame {
            width: 4,
            height: 2,
            rgba: pixel.repeat(8),
        })
    }
}

/// The OS fake.
#[derive(Default)]
pub struct FakeOs {
    /// The window server answers no list.
    pub is_unlisted: bool,
    pub list_reads: usize,
    pub windows: Vec<CgWindow>,
    /// Windows that another part of the desktop opens meanwhile.
    pub opened: Arc<Mutex<Vec<CgWindow>>>,
    pub starts: BTreeMap<u32, u64>,
    pub start_reads: BTreeMap<u32, u32>,
    pub ax: BTreeMap<u32, AxWindowFacts>,
    /// Applications that do not answer accessibility.
    pub hung: BTreeSet<u32>,
    pub ax_asked: BTreeMap<u32, u32>,
    pub frontmost: Option<u32>,
    /// Unscripted windows and displays read as a missing SkyLight symbol.
    pub spaces: BTreeMap<u32, Vec<u64>>,
    pub managed: Option<Vec<ManagedDisplay>>,
    /// What the displays read after the next window's memberships: the person changes Space.
    pub switch: Option<Vec<ManagedDisplay>>,
    pub displays: Vec<DisplayRecord>,
    pub skylight: Option<FakeSkylight>,
    pub helper: FakeHelper,
    pub children: Vec<u32>,
    pub replacement: Option<Vec<u32>>,
}

impl FakeOs {
    pub fn with_windows(windows: Vec<CgWindow>) -> Self {
        let starts = windows
            .iter()
            .map(|w| (w.pid, 1_000 + u64::from(w.pid)))
            .collect();
        Self {
            windows,
            starts,
            displays: vec![DisplayRecord {
                id: 1,
                bounds: rect(0.0, 0.0, 1440.0, 900.0),
                pixel_width: 2880,
                pixel_height: 1800,
                main: true,
            }],
            ..Self::default()
        }
    }
}

impl SpaceReader for FakeOs {
    fn window_spaces(&mut self, number: u32) -> Result<Vec<u64>, SpaceFault> {
        if let Some(displays) = self.switch.take() {
            self.managed = Some(displays);
        }
        let ids = self.spaces.get(&number).cloned();
        ids.ok_or(SpaceFault::SymbolMissing)
    }

    fn managed_displays(&mut self) -> Result<Vec<ManagedDisplay>, SpaceFault> {
        self.managed.clone().ok_or(SpaceFault::SymbolMissing)
    }
}

impl CaptureOs for FakeOs {
    fn window_list(&mut self) -> Result<Vec<CgWindow>, Refusal> {
        if self.is_unlisted {
            return Err(Refusal::new(
                EngineCode::Internal,
                Reason::WindowsUnsupported,
            ));
        }
        self.list_reads += 1;
        let opened = self.opened.lock().expect("opened");
        Ok(self.windows.iter().chain(opened.iter()).cloned().collect())
    }

    fn process_start(&mut self, pid: u32) -> Option<u64> {
        *self.start_reads.entry(pid).or_default() += 1;
        self.starts.get(&pid).copied()
    }

    fn bundle_id(&mut self, pid: u32) -> Option<String> {
        Some(format!("com.example.app{pid}"))
    }

    fn frontmost_pid(&mut self) -> Option<u32> {
        self.frontmost
    }

    fn ax_window(&mut self, window: &CgWindow) -> AxWindow {
        *self.ax_asked.entry(window.pid).or_default() += 1;
        if self.hung.contains(&window.pid) {
            return AxWindow::Unanswered;
        }
        let facts = self.ax.get(&window.number).cloned();
        facts.map_or(AxWindow::NotListed, AxWindow::Known)
    }

    fn displays(&mut self) -> Result<Vec<DisplayRecord>, Refusal> {
        Ok(self.displays.clone())
    }

    fn skylight(&mut self) -> Option<&mut dyn SkylightCapture> {
        self.skylight
            .as_mut()
            .map(|s| s as &mut dyn SkylightCapture)
    }

    fn helper_pids(&mut self) -> Result<std::collections::BTreeSet<u32>, Refusal> {
        if self.helper.requests.len() == 1 {
            if let Some(children) = self.replacement.take() {
                self.children = children;
            }
        }
        Ok(self.children.iter().copied().collect())
    }

    fn helper(&mut self) -> Result<&mut dyn CaptureHelper, CaptureFault> {
        Ok(&mut self.helper)
    }
}
