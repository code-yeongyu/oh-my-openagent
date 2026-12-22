//! An X server with scripted windows that records every click it is given.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::capture::server::{PixelRect, WindowPlacement, XError};
use omo_computer_backend_atspi::process::{ClientProcess, ProcessFacts};

use super::server::{Click, Hit, InputServer, RootPoint};
use super::toolkit::Evidence;

pub const TARGET: u32 = 9;
pub const BUTTON: u32 = 90;
pub const OWNER: ClientProcess = ClientProcess {
    pid: 4242,
    facts: ProcessFacts {
        start: 777,
        elevated: false,
    },
};

pub struct Scene {
    pub clicks: Vec<Click>,
    pub clients: BTreeMap<u32, ClientProcess>,
    pub rect: PixelRect,
    pub evidence: Option<Evidence>,
    pub viewable: bool,
    pub minimized: bool,
    /// Whether a client selected core button events inside the target.
    pub listens: bool,
    pub refuses: bool,
}

/// A handle on the scene, so a test can change the desktop while the backend holds the server.
#[derive(Clone)]
pub struct FakeInput(Arc<Mutex<Scene>>);

impl FakeInput {
    /// A 200x100 Tk window at (300, 200) with one button window filling it.
    pub fn tk() -> Self {
        Self(Arc::new(Mutex::new(Scene {
            clicks: Vec::new(),
            clients: BTreeMap::from([(TARGET, OWNER), (BUTTON, OWNER)]),
            rect: PixelRect {
                x: 300,
                y: 200,
                width: 200,
                height: 100,
            },
            evidence: Some(Evidence {
                libraries: vec!["libtk8.6.so".into()],
                ..Evidence::default()
            }),
            viewable: true,
            minimized: false,
            listens: true,
            refuses: false,
        })))
    }

    pub fn scene(&self) -> MutexGuard<'_, Scene> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl InputServer for FakeInput {
    fn client(&self, window: u32) -> Result<Option<ClientProcess>, XError> {
        Ok(self.scene().clients.get(&window).copied())
    }

    fn placement(&self, window: u32) -> Result<Option<WindowPlacement>, XError> {
        let scene = self.scene();
        Ok((window == TARGET).then_some(WindowPlacement {
            rect: scene.rect,
            border: 0,
            viewable: scene.viewable,
            minimized: scene.minimized,
            visual: 33,
        }))
    }

    fn evidence(&self, _pid: u32) -> Option<Evidence> {
        self.scene().evidence.clone()
    }

    fn hit(&self, _target: u32, at: RootPoint) -> Result<Option<Hit>, XError> {
        let scene = self.scene();
        let local =
            |value: i16, origin: i32| i16::try_from(i32::from(value) - origin).unwrap_or(i16::MAX);
        Ok(scene.listens.then_some(Hit {
            window: BUTTON,
            local: RootPoint {
                x: local(at.x, scene.rect.x),
                y: local(at.y, scene.rect.y),
            },
        }))
    }

    fn deliver(&self, click: Click) -> Result<(), XError> {
        let mut scene = self.scene();
        if scene.refuses {
            return Err(XError("BadWindow".into()));
        }
        scene.clicks.push(click);
        Ok(())
    }
}
