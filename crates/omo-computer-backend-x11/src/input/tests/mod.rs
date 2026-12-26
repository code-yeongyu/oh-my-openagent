mod clicks;
mod refusals;

use omo_computer_core::backend::{Delivered, InputEvent, Refusal, Route};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::params::{Button, Point};

use super::fake::{FakeInput, BUTTON, OWNER, TARGET};
use super::server::Click;
use super::{BackgroundPointer, Listed, ListedWindow};

const HELD: Delivered = Delivered { count: 0, of: 1 };
const SENT: Delivered = Delivered { count: 1, of: 1 };

struct Rig {
    server: FakeInput,
    pointer: BackgroundPointer,
    listed: Listed,
}

impl Rig {
    fn at_scale(scale: f64) -> Self {
        let server = FakeInput::tk();
        Self {
            pointer: BackgroundPointer::new(Box::new(server.clone())),
            server,
            listed: Listed::from([(
                TARGET,
                ListedWindow {
                    process: OWNER,
                    scale,
                },
            )]),
        }
    }

    fn post(&mut self, event: InputEvent) -> Result<Delivered, Refusal> {
        self.pointer.post(
            &event,
            &Route::BackgroundWindow {
                window: TARGET.to_string(),
            },
            &self.listed,
        )
    }

    fn click(&mut self, x: f64, y: f64) -> Result<Delivered, Refusal> {
        self.post(InputEvent::PointerMove(Point { x, y }))?;
        self.post(button(true))?;
        self.post(button(false))
    }

    fn clicks(&self) -> Vec<Click> {
        self.server.scene().clicks.clone()
    }
}

fn button(down: bool) -> InputEvent {
    InputEvent::Button {
        button: Button::Left,
        down,
    }
}

fn aim() -> InputEvent {
    InputEvent::PointerMove(Point { x: 310.0, y: 220.0 })
}

fn background(reason: Reason) -> Refusal {
    Refusal::new(EngineCode::BackgroundUnavailable, reason)
}
