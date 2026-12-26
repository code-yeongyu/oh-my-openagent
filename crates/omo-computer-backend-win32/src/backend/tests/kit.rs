//! A scripted Windows behind every seam of the assembly.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use omo_computer_core::backend::{BackendClock, BackendResult, Colour, Presence};
use omo_computer_core::listing::Placement;
use omo_computer_core::session_state::{Tristate, UnknownLiteral};

use super::parts::{Automation, Hooks, Screen, Surface};
use crate::backend::host::{Aim, Host, Process, TopLevel};
use crate::backend::{assemble, Desktop, LeaseGuard, Pieces, Win32Backend};
use crate::displays::{Monitor, PhysRect};
use crate::foreground::desk::Window;
use crate::guard::{HearsTheUser, UserInput};

pub const EDITOR: Window = Window(100);
pub const ADMIN: Window = Window(200);
pub const EDITOR_PID: u32 = 10;
pub const STARTED: u64 = 777;

pub const fn rect(x: i32, y: i32, width: i32, height: i32) -> PhysRect {
    PhysRect {
        x,
        y,
        width,
        height,
    }
}

pub fn monitor(number: u8, bounds: PhysRect) -> Monitor {
    Monitor {
        device_name: format!(r"\\.\DISPLAY{number}"),
        handle: isize::from(number),
        bounds,
        primary: number == 1,
        dpi: 96,
    }
}

pub fn top_level(window: Window, image: &str) -> TopLevel {
    TopLevel {
        window,
        pid: EDITOR_PID,
        process: Some(Process {
            start: STARTED,
            image: image.to_owned(),
        }),
        class: "Window".to_owned(),
        title: "Untitled".to_owned(),
        bounds: rect(10, 10, 200, 100),
        minimized: false,
        cloaked: false,
        click_through: false,
        elevated: false,
        placement: Placement::Current,
    }
}

/// What the scripted Windows is asked, in order, and how it answers.
pub struct State {
    pub windows: Vec<TopLevel>,
    pub under_pointer: Option<Window>,
    pub front: Option<Window>,
    pub hung: BTreeSet<u32>,
    pub running: bool,
    pub session_active: Tristate,
    pub log: Vec<String>,
    /// What the lease was given to hear the user with.
    pub user_input: Option<Box<dyn UserInput>>,
}

#[derive(Clone)]
pub struct Script {
    pub state: Arc<Mutex<State>>,
    now: Arc<AtomicU64>,
}

impl Script {
    pub fn new() -> Self {
        let state = State {
            windows: vec![top_level(EDITOR, "notepad.exe")],
            under_pointer: Some(EDITOR),
            front: Some(EDITOR),
            hung: BTreeSet::new(),
            running: true,
            session_active: Tristate::Known(true),
            log: Vec::new(),
            user_input: None,
        };
        Self {
            state: Arc::new(Mutex::new(state)),
            now: Arc::new(AtomicU64::new(1_000)),
        }
    }

    pub fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("script")
    }

    pub fn log(&self, line: String) {
        self.lock().log.push(line);
    }

    pub fn take_log(&self) -> Vec<String> {
        std::mem::take(&mut self.lock().log)
    }
}

impl BackendClock for Script {
    fn now_ms(&self) -> u64 {
        self.now.load(Ordering::SeqCst)
    }

    fn wait_ms(&self, ms: u64) {
        self.now.fetch_add(ms, Ordering::SeqCst);
    }
}

impl Host for Script {
    fn windows(&self) -> Vec<TopLevel> {
        self.lock().windows.clone()
    }

    fn monitors(&self) -> Vec<Monitor> {
        vec![monitor(1, rect(0, 0, 1920, 1080))]
    }

    fn receiver(&self, aim: Aim) -> Option<Window> {
        match aim {
            Aim::Pointer => self.lock().under_pointer,
            Aim::Keyboard => self.lock().front,
        }
    }

    fn owner(&self, window: Window) -> Option<u32> {
        let state = self.lock();
        let found = state.windows.iter().find(|known| known.window == window);
        found.map(|known| known.pid)
    }

    fn is_elevated(&self, window: Window) -> bool {
        window == ADMIN
    }

    fn is_hung(&self, window: Window) -> bool {
        self.lock().hung.contains(&window.0)
    }

    fn is_running(&self, pid: u32, start: u64) -> bool {
        self.lock().running && (pid, start) == (EDITOR_PID, STARTED)
    }

    fn executable_path(&self, pid: u32) -> Option<String> {
        (pid == EDITOR_PID).then(|| r"C:\Windows\notepad.exe".to_owned())
    }

    fn session_active(&self) -> Tristate {
        self.lock().session_active
    }

    fn presence(&self) -> Box<dyn Presence> {
        Box::new(Border(self.clone()))
    }
}

struct Border(Script);

impl Presence for Border {
    fn set_colour(&mut self, colour: Colour) {
        self.0.log(format!("colour {colour:?}"));
    }

    fn show(&mut self) -> BackendResult<()> {
        Ok(())
    }

    fn hide(&mut self) -> BackendResult<()> {
        Ok(())
    }
}

pub struct Scripted;

impl Desktop for Scripted {
    type Capture = Screen;
    type Uia = Automation;
    type Surface = Surface;
    type Host = Script;
}

pub fn assembled(session_id: u32) -> (Win32Backend<Scripted>, LeaseGuard<Hooks>, Script) {
    let script = Script::new();
    let (backend, guard) = around(&script, session_id, Hooks(script.clone()));
    (backend, guard, script)
}

pub fn assembled_with<G: HearsTheUser>(
    session_id: u32,
    guard: G,
) -> (Win32Backend<Scripted>, LeaseGuard<G>, Script) {
    let script = Script::new();
    let (backend, guard) = around(&script, session_id, guard);
    (backend, guard, script)
}

fn around<G: HearsTheUser>(
    script: &Script,
    session_id: u32,
    guard: G,
) -> (Win32Backend<Scripted>, LeaseGuard<G>) {
    let pieces = Pieces {
        capture: Screen(session_id),
        uia: Some(Automation(script.clone())),
        surface: Surface(script.clone()),
        host: script.clone(),
    };
    assemble(pieces, guard)
}

pub const UNKNOWN: Tristate = Tristate::Unknown(UnknownLiteral::Unknown);
