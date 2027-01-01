//! The parts around the scripted host: a lease, a screen, a UI Automation server and a guard.

use omo_computer_core::ax::Slice;
use omo_computer_core::backend::foreground::{Foreground, Origin, Visit};
use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_core::backend::{BackendClock, BackendResult, Delivered, Refusal, TaggedInput};

use super::kit::{monitor, rect, Script, EDITOR_PID};
use crate::backend::LeaseSurface;
use crate::capture::seam::CaptureOs;
use crate::capture::session::SessionCondition;
use crate::capture::types::{CaptureFault, RawFrame, WindowFacts};
use crate::displays::Monitor;
use crate::guard::{HearsTheUser, UserInput};
use crate::uia::handlers::HandlerSet;
use crate::uia::seam::{Change, Element, Owner, Props, UiaServer};

/// How far the UI Automation server's clock runs ahead of the backend's.
const UIA_AHEAD_MS: u64 = 5_000;

/// The lease of the live desktop, reduced to what it was told.
pub struct Surface(pub Script);

impl Foreground for Surface {
    fn origin(&mut self) -> BackendResult<Origin> {
        self.0.log("origin".to_owned());
        Ok(Origin::default())
    }

    fn enter(&mut self, window: &str) -> BackendResult<Visit> {
        self.0.log(format!("enter {window}"));
        Ok(Visit {
            pid: EDITOR_PID,
            space: None,
        })
    }

    fn restore(&mut self, _observed: &Origin, desired: &Origin) -> BackendResult<Origin> {
        self.0.log("restore".to_owned());
        Ok(desired.clone())
    }

    fn release_held(&mut self) {
        self.0.log("release".to_owned());
    }
}

impl LeaseSurface for Surface {
    fn set_tag(&mut self, tag: u64) {
        self.0.log(format!("tag {tag}"));
    }

    fn listen(&mut self, user_input: Box<dyn UserInput>) {
        self.0.lock().user_input = Some(user_input);
    }

    fn post(&mut self, input: &TaggedInput) -> BackendResult<Delivered> {
        self.0.log(format!("post {:?}", input.event));
        Ok(Delivered { count: 1, of: 1 })
    }
}

/// Session 2 of a machine with one monitor, or a service in Session 0.
pub struct Screen(pub u32);

impl CaptureOs for Screen {
    fn session_id(&self) -> u32 {
        self.0
    }

    fn wgc_supported(&mut self) -> bool {
        true
    }

    fn session(&mut self) -> SessionCondition {
        SessionCondition::UNKNOWN
    }

    fn monitors(&mut self) -> Result<Vec<Monitor>, Refusal> {
        Ok(vec![monitor(1, rect(0, 0, 4, 2))])
    }

    fn window(&mut self, _hwnd: isize) -> Option<WindowFacts> {
        None
    }

    fn wgc_window(&mut self, _: isize, _: bool) -> Result<RawFrame, CaptureFault> {
        Err(CaptureFault::ItemUnavailable)
    }

    fn wgc_monitor(&mut self, monitor: &Monitor, _: bool) -> Result<RawFrame, CaptureFault> {
        Ok(RawFrame {
            width: 4,
            height: 2,
            bgra: [0xFF; 32].to_vec(),
            origin: monitor.bounds,
        })
    }

    fn print_window(&mut self, _: isize, _: bool) -> Result<RawFrame, CaptureFault> {
        Err(CaptureFault::NullFrame)
    }

    fn bitblt_monitor(&mut self, _: &Monitor, _: bool) -> Result<RawFrame, CaptureFault> {
        Err(CaptureFault::NullFrame)
    }
}

/// A UI Automation server that is asked only to wait.
pub struct Automation(pub Script);

impl UiaServer for Automation {
    fn now_ms(&self) -> u64 {
        self.0.now_ms() + UIA_AHEAD_MS
    }

    fn window_owner(&mut self, _hwnd: u32) -> Option<Owner> {
        None
    }

    fn window(&mut self, _hwnd: u32) -> Option<Element> {
        None
    }

    fn read(&mut self, _: Element, _: u64) -> Slice<Option<Props>> {
        Slice::Read(None)
    }

    fn children(&mut self, _: Element, _: u32, _: u32, _: u64) -> Slice<Vec<Element>> {
        Slice::Read(Vec::new())
    }

    fn watch(&mut self, _hwnd: u32, wanted: HandlerSet) -> HandlerSet {
        wanted
    }

    fn unwatch(&mut self, _hwnd: u32) {}

    fn wait_change(&mut self, until_ms: u64) -> Option<Change> {
        self.0.wait_ms(until_ms.saturating_sub(self.now_ms()));
        None
    }
}

/// A guard that only notes what reaches it.
pub struct Hooks(pub Script);

/// Hooks that hear nobody.
#[derive(Debug)]
struct Deaf;

impl UserInput for Deaf {
    fn count(&self) -> Option<u64> {
        None
    }
}

impl HearsTheUser for Hooks {
    fn user_input(&self) -> Box<dyn UserInput> {
        Box::new(Deaf)
    }
}

impl InputGuard for Hooks {
    fn arm(&mut self, policy: GuardPolicy) -> BackendResult<()> {
        self.0.log(format!("arm {:?}", policy.engine_tag));
        Ok(())
    }

    fn poll(&mut self) -> BackendResult<Option<GuardSignal>> {
        Ok(Some(GuardSignal::Escape))
    }

    fn disarm(&mut self) -> Option<GuardSignal> {
        self.0.log("disarm".to_owned());
        None
    }
}
