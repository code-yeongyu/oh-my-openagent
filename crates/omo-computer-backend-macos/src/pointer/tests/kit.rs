//! A window server for the route: scripted windows, and a delivery log with one line per post,
//! so an event handed over twice is received twice, as the shared entry point does on macOS
//! (`probes/macos-spi.tsv:post-to-pid-distinct`).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use omo_computer_core::backend::{BackendResult, InputEvent, Refusal, TaggedInput};
use omo_computer_core::listing::{Placement, Rect};
use omo_computer_core::params::{Button, Point};

use crate::capture::types::CgWindow;
use crate::pointer::event::{Kind, StampedEvent};
use crate::pointer::recipe::Step;
use crate::pointer::seam::PointerOs;
use crate::pointer::{Address, BackgroundPointer};

pub const TARGET: u32 = 101;
pub const PID: u32 = 4242;
pub const TAG: u64 = 0x6f6d_6f63;
pub const BODY: Point = Point { x: 150.0, y: 300.0 };

pub struct FakeServer {
    pub windows: Vec<CgWindow>,
    pub start: u64,
    pub close_button: Option<Rect>,
    /// What the target app's own hit test answers.
    pub app_window: Option<u32>,
    pub delivered: Vec<StampedEvent>,
    pub waited: Vec<Duration>,
    pub refuse: Option<Refusal>,
    /// What happens on the desktop during the next pause of the recipe.
    pub during_wait: Option<fn(&mut Self)>,
    pub is_over: bool,
    paused: Duration,
    /// Releases posted, primer taps included; it outlives the server.
    pub ups: Arc<AtomicUsize>,
}

pub fn window(number: u32, pid: u32) -> CgWindow {
    CgWindow {
        number,
        pid,
        owner: "Fixture".to_owned(),
        title: String::new(),
        bounds: Rect {
            x: 100.0,
            y: 200.0,
            width: 400.0,
            height: 300.0,
        },
        layer: 0,
        on_screen: true,
    }
}

impl Default for FakeServer {
    fn default() -> Self {
        Self {
            windows: vec![window(TARGET, PID)],
            start: 7,
            close_button: Some(Rect {
                x: 108.0,
                y: 207.0,
                width: 14.0,
                height: 14.0,
            }),
            app_window: Some(TARGET),
            delivered: Vec::new(),
            waited: Vec::new(),
            refuse: None,
            during_wait: None,
            is_over: false,
            paused: Duration::ZERO,
            ups: Arc::default(),
        }
    }
}

impl PointerOs for FakeServer {
    fn windows(&self) -> BackendResult<Vec<CgWindow>> {
        Ok(self.windows.clone())
    }

    fn process_start(&self, _pid: u32) -> Option<u64> {
        Some(self.start)
    }

    fn close_button(&self, _window: &CgWindow) -> Option<Rect> {
        self.close_button
    }

    fn app_window_at(&self, _pid: u32, _point: Point) -> Option<u32> {
        self.app_window
    }

    fn gesture(&mut self) -> i64 {
        77
    }

    fn is_interrupted(&self) -> bool {
        self.is_over
    }

    fn wait(&mut self, pause: Duration) {
        self.paused += pause;
        if let Some(happen) = self.during_wait.take() {
            happen(self);
        }
    }

    fn post(&mut self, steps: &[Step]) -> BackendResult<()> {
        if let Some(refusal) = self.refuse.clone() {
            return Err(refusal);
        }
        for step in steps {
            self.waited
                .push(step.wait + std::mem::take(&mut self.paused));
            if matches!(step.event.kind, Kind::Up(_)) {
                self.ups.fetch_add(1, Ordering::Relaxed);
            }
            self.delivered.push(step.event.clone());
        }
        Ok(())
    }
}

pub fn route() -> BackgroundPointer<FakeServer> {
    BackgroundPointer::new(FakeServer::default())
}

pub fn at(placement: Placement) -> Address<'static> {
    Address {
        window: "101",
        placement,
        modifiers: 0,
    }
}

pub const fn input(event: InputEvent) -> TaggedInput {
    TaggedInput { event, tag: TAG }
}

pub const fn hover(point: Point) -> TaggedInput {
    input(InputEvent::PointerMove(point))
}

pub const fn button(down: bool) -> TaggedInput {
    input(InputEvent::Button {
        button: Button::Left,
        down,
    })
}

/// The hover, press and release the session sends for one click.
pub fn click(
    pointer: &mut BackgroundPointer<FakeServer>,
    to: &Address<'_>,
    point: Point,
) -> BackendResult<()> {
    for event in [hover(point), button(true), button(false)] {
        pointer.post(to, &event)?;
    }
    Ok(())
}

/// The events a window sees at the aimed point: the location-less primer taps are not among them.
pub fn received(pointer: &BackgroundPointer<FakeServer>) -> Vec<(Kind, Point)> {
    let located = pointer.os().delivered.iter().filter(|e| e.at.x >= 0.0);
    located.map(|e| (e.kind, e.at)).collect()
}
