//! A scripted Windows: monitors, one window, one answer per route, and the calls it received.

use omo_computer_core::backend::{BackendResult, CaptureOptions, FrameBytes, Refusal, Target};
use omo_computer_core::error::{EngineCode, Reason};

use crate::capture::seam::CaptureOs;
use crate::capture::session::SessionCondition;
use crate::capture::types::{CaptureFault, RawFrame, WindowFacts};
use crate::capture::Capturer;
use crate::displays::{Monitor, PhysRect};

pub(super) type Answer = Result<RawFrame, CaptureFault>;

pub(super) const HWND: isize = 0x0002_0A3C;
/// The visible frame of the scripted window.
pub(super) const FRAME: PhysRect = rect(100, 100, 40, 30);
/// What `GetWindowRect` answers for it: the frame plus the invisible resize border.
pub(super) const WINDOW: PhysRect = rect(92, 100, 56, 38);

pub(super) const BLUE: [u8; 4] = [0xF0, 0x80, 0x10, 0xFF];
pub(super) const GRAY: [u8; 4] = [0xE0, 0xE0, 0xE0, 0xFF];
/// Near black without being blank.
pub(super) const DARK: [u8; 4] = [0x02, 0x02, 0x02, 0xFF];
pub(super) const CLEAR: [u8; 4] = [0, 0, 0, 0];

pub(super) const OPTIONS: CaptureOptions = CaptureOptions {
    cursor: false,
    crosshair: None,
    region: None,
};

pub(super) const fn rect(x: i32, y: i32, width: i32, height: i32) -> PhysRect {
    PhysRect {
        x,
        y,
        width,
        height,
    }
}

pub(super) fn monitor(number: u8, bounds: PhysRect, dpi: u32) -> Monitor {
    Monitor {
        device_name: format!(r"\\.\DISPLAY{number}"),
        handle: isize::from(number),
        bounds,
        primary: number == 1,
        dpi,
    }
}

pub(super) fn solid(origin: PhysRect, bgra: [u8; 4]) -> RawFrame {
    let count = usize::try_from(origin.width * origin.height).expect("area");
    RawFrame {
        width: u32::try_from(origin.width).expect("width"),
        height: u32::try_from(origin.height).expect("height"),
        bgra: bgra.repeat(count),
        origin,
    }
}

/// `frame` with the first `rows` rows below its visible top painted white.
pub(super) fn bright_rows(mut frame: RawFrame, rows: usize) -> RawFrame {
    let stride = usize::try_from(frame.width).expect("width") * 4;
    frame.bgra[stride..stride * (1 + rows)].fill(0xFF);
    frame
}

pub(super) struct ScriptedOs {
    pub(super) session_id: u32,
    pub(super) wgc: bool,
    pub(super) session: SessionCondition,
    pub(super) monitors: Vec<Monitor>,
    pub(super) facts: WindowFacts,
    pub(super) wgc_window: Answer,
    pub(super) print_window: Answer,
    /// The fault every WGC monitor capture answers; `None` paints the monitor.
    pub(super) wgc_monitor: Option<CaptureFault>,
    /// The colour of each monitor, by its place in the list.
    pub(super) paint: Vec<[u8; 4]>,
    pub(super) calls: Vec<&'static str>,
}

impl ScriptedOs {
    pub(super) fn new(wgc: bool) -> Self {
        Self {
            session_id: 2,
            wgc,
            session: SessionCondition::UNKNOWN,
            monitors: vec![monitor(1, rect(0, 0, 192, 108), 144)],
            facts: WindowFacts {
                iconic: false,
                cloaked: false,
                hung: false,
                elevated: false,
                frame_bounds: FRAME,
            },
            wgc_window: Err(CaptureFault::ItemUnavailable),
            print_window: Ok(solid(WINDOW, GRAY)),
            wgc_monitor: None,
            paint: vec![BLUE, GRAY],
            calls: Vec::new(),
        }
    }

    fn painted(&self, monitor: &Monitor) -> RawFrame {
        let at = self
            .monitors
            .iter()
            .position(|known| known == monitor)
            .expect("a listed monitor");
        solid(monitor.bounds, self.paint[at])
    }
}

impl CaptureOs for ScriptedOs {
    fn session_id(&self) -> u32 {
        self.session_id
    }
    fn wgc_supported(&mut self) -> bool {
        self.calls.push("wgc_supported");
        self.wgc
    }
    fn session(&mut self) -> SessionCondition {
        self.calls.push("session");
        self.session
    }
    fn monitors(&mut self) -> Result<Vec<Monitor>, Refusal> {
        Ok(self.monitors.clone())
    }
    fn window(&mut self, hwnd: isize) -> Option<WindowFacts> {
        self.calls.push("window");
        (hwnd == HWND).then_some(self.facts)
    }
    fn wgc_window(&mut self, _hwnd: isize, _cursor: bool) -> Answer {
        self.calls.push("wgc_window");
        self.wgc_window.clone()
    }
    fn wgc_monitor(&mut self, monitor: &Monitor, _cursor: bool) -> Answer {
        self.calls.push("wgc_monitor");
        self.wgc_monitor
            .map_or_else(|| Ok(self.painted(monitor)), Err)
    }
    fn print_window(&mut self, _hwnd: isize, _cursor: bool) -> Answer {
        self.calls.push("print_window");
        self.print_window.clone()
    }
    fn bitblt_monitor(&mut self, monitor: &Monitor, _cursor: bool) -> Answer {
        self.calls.push("bitblt_monitor");
        Ok(self.painted(monitor))
    }
}

/// One capture and the capture calls it made (the session's setup probe is left out).
pub(super) fn shoot(
    os: ScriptedOs,
    target: &Target,
) -> (BackendResult<FrameBytes>, Vec<&'static str>) {
    let mut capturer = Capturer::new(os);
    let reply = capturer.capture(target, &OPTIONS);
    let calls = capturer
        .os()
        .calls
        .iter()
        .copied()
        .filter(|call| *call != "wgc_supported" && *call != "session" && *call != "window")
        .collect();
    (reply, calls)
}

pub(super) fn window_target() -> Target {
    Target::Window(HWND.to_string())
}

/// The refusal of `reply`, which the core error table must know.
pub(super) fn refused(reply: BackendResult<FrameBytes>) -> (EngineCode, Option<Reason>) {
    let refusal = reply.expect_err("a refusal");
    let reason = refusal.reason.map(Reason::wire);
    omo_computer_core::error::from_wire(refusal.code.number(), reason)
        .expect("a refusal the error table carries");
    (refusal.code, refusal.reason)
}

/// The RGB pixel of a PNG frame.
pub(super) fn pixel(frame: &FrameBytes, x: u32, y: u32) -> [u8; 3] {
    let image = image::load_from_memory(&frame.bytes)
        .expect("a PNG")
        .to_rgb8();
    assert_eq!(image.dimensions(), (frame.width, frame.height));
    image.get_pixel(x, y).0
}
