//! A fake window server. A posted key lands in the window its application has as key at that
//! moment, whatever window the caller meant, so a route that skips a check types into the wrong
//! window here just as it would on a desktop.

use std::collections::{BTreeMap, VecDeque};

use crate::keys::seam::{Focus, FocusRead, KeyDesk, KeyEvent, KeyTarget};

/// The application the engine types into, with the window it wants and the one it must not touch.
pub const APP: u32 = 20;
pub const WANTED: u32 = 102;
pub const SIBLING: u32 = 101;
/// The user's own application.
pub const USER_APP: u32 = 10;
pub const USER_WINDOW: u32 = 11;
pub const TAG: u64 = 0x006f_6d6f;

pub const TARGET: KeyTarget = KeyTarget {
    pid: APP,
    window: WANTED,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Move {
    FocusRecord(u32),
    KeyWindow(u32),
    AxFocus(u32),
}

/// What one attempt to move key focus does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect {
    Works,
    /// Accepted, and the key window stays where it was.
    Ignored,
    Refused,
    /// Accepted, and the key window moves this many milliseconds later.
    Late(u64),
}

/// Something that happens on the desktop at a moment the engine does not choose.
#[derive(Debug, Clone, Copy)]
pub enum Happens {
    /// The user clicks `window` of `pid`.
    UserClicks {
        pid: u32,
        window: u32,
    },
    /// The user brings `pid` forward from the keyboard, which clicks and raises nothing.
    UserSwitchesTo(u32),
    /// The application moves key focus by itself, as a new or closed window does.
    AppFocuses(Option<u32>),
    WindowCloses,
    /// The user presses keys without changing the focus.
    UserTypes,
    /// The user ends the lease the stroke runs beside.
    LeaseEnds,
}

pub struct FakeServer {
    now: u64,
    /// When the user ends the lease the stroke runs beside.
    pub ended_at: Option<u64>,
    pub focus: BTreeMap<u32, Focus>,
    pub unreadable: Vec<u32>,
    pub front: Option<u32>,
    /// The front-most window of the engine's application.
    pub top: Option<u32>,
    last_input: Option<u64>,
    last_click: Option<u64>,
    pub exists: bool,
    /// The front application drops its focused element when another one is made key (#12701).
    pub front_is_electron: bool,
    /// What successive key-window moves do; the ones past the end work.
    pub effects: VecDeque<Effect>,
    /// Happens when this many key events have landed.
    pub after_keys: Option<(usize, Happens)>,
    /// Happens right after this many moves have been made.
    pub after_moves: Option<(usize, Happens)>,
    /// Happens at this time, and ends a wait for a focus change.
    pub at: Option<(u64, Happens)>,
    pub refuse_post: bool,
    pub refuse_releases: bool,
    pub strokes_ended: usize,
    pub moves: Vec<Move>,
    /// Every key event and the window that got it.
    pub received: Vec<(Option<u32>, KeyEvent)>,
}

impl FakeServer {
    /// The user is in their own application; the target's application has its other window key.
    pub fn new() -> Self {
        let at = |window| Focus {
            window: Some(window),
            element_window: Some(window),
        };
        Self {
            now: 10_000,
            ended_at: None,
            focus: BTreeMap::from([(APP, at(SIBLING)), (USER_APP, at(USER_WINDOW))]),
            unreadable: Vec::new(),
            front: Some(USER_APP),
            top: Some(SIBLING),
            last_input: None,
            last_click: None,
            exists: true,
            front_is_electron: false,
            effects: VecDeque::new(),
            after_keys: None,
            after_moves: None,
            at: None,
            refuse_post: false,
            refuse_releases: false,
            strokes_ended: 0,
            moves: Vec::new(),
            received: Vec::new(),
        }
    }

    pub fn user_input_ago(&mut self, ms: u64) {
        self.last_input = Some(self.now - ms);
    }

    /// The user's last input was a click, this long ago.
    pub fn user_click_ago(&mut self, ms: u64) {
        self.user_input_ago(ms);
        self.last_click = self.last_input;
    }

    pub fn elapsed(&self) -> u64 {
        self.now - 10_000
    }

    pub fn key_window(&self, pid: u32) -> Option<u32> {
        self.focus[&pid].window
    }

    /// The windows that received a key event, in order and without repeats.
    pub fn typed_into(&self) -> Vec<Option<u32>> {
        let mut windows: Vec<_> = self.received.iter().map(|(window, _)| *window).collect();
        windows.dedup();
        windows
    }

    /// The text `window` received.
    pub fn text_in(&self, window: u32) -> String {
        self.received
            .iter()
            .filter(|(got, event)| *got == Some(window) && event.down)
            .filter_map(|(_, event)| event.text)
            .collect()
    }

    pub fn happens(&mut self, what: Happens) {
        match what {
            Happens::UserClicks { pid, window } => {
                self.set_key(pid, Some(window));
                self.front = Some(pid);
                if pid == APP {
                    self.top = Some(window);
                }
                self.last_input = Some(self.now);
                self.last_click = self.last_input;
            }
            Happens::UserSwitchesTo(pid) => {
                self.front = Some(pid);
                self.last_input = Some(self.now);
            }
            Happens::AppFocuses(window) => self.set_key(APP, window),
            Happens::WindowCloses => {
                self.exists = false;
                self.set_key(APP, Some(SIBLING));
            }
            Happens::UserTypes => self.last_input = Some(self.now),
            Happens::LeaseEnds => self.ended_at = Some(self.now),
        }
    }

    fn set_key(&mut self, pid: u32, window: Option<u32>) {
        let focus = Focus {
            window,
            element_window: window,
        };
        self.focus.insert(pid, focus);
    }

    fn made(&mut self, step: Move) {
        self.moves.push(step);
        let due = self
            .after_moves
            .take_if(|(count, _)| *count == self.moves.len());
        if let Some((_, what)) = due {
            self.happens(what);
        }
    }

    fn move_key(&mut self, target: KeyTarget) -> bool {
        match self.effects.pop_front().unwrap_or(Effect::Works) {
            Effect::Works => {
                self.set_key(target.pid, Some(target.window));
                true
            }
            Effect::Ignored => true,
            Effect::Refused => false,
            Effect::Late(ms) => {
                let moves = Happens::AppFocuses(Some(target.window));
                self.at = Some((self.now + ms, moves));
                true
            }
        }
    }
}

impl KeyDesk for &mut FakeServer {
    fn now_ms(&self) -> u64 {
        self.now
    }

    fn is_interrupted(&self) -> bool {
        self.ended_at.is_some_and(|at| at <= self.now)
    }

    fn window_exists(&mut self, _target: KeyTarget) -> bool {
        self.exists
    }

    fn focus(&mut self, pid: u32) -> FocusRead {
        if self.unreadable.contains(&pid) {
            FocusRead::Unreadable
        } else {
            FocusRead::Focus(self.focus[&pid])
        }
    }

    fn front_pid(&mut self) -> Option<u32> {
        self.front
    }

    fn top_window(&mut self, _pid: u32) -> Option<u32> {
        self.top
    }

    fn user_idle_ms(&mut self) -> u64 {
        self.last_input.map_or(u64::MAX, |at| self.now - at)
    }

    fn user_click_age_ms(&mut self) -> Option<u64> {
        self.last_click.map(|at| self.now - at)
    }

    fn wait_focus_change(&mut self, _pid: u32, until_ms: u64) {
        if let Some((at, what)) = self.at.take_if(|(at, _)| *at <= until_ms) {
            self.now = at;
            self.happens(what);
        } else {
            self.now = until_ms;
        }
    }

    fn focus_record(&mut self, target: KeyTarget) -> bool {
        let refused = self.effects.front() == Some(&Effect::Refused);
        if self.front_is_electron && self.front.is_some_and(|front| front != target.pid) {
            let front = self.front.and_then(|pid| self.focus.get_mut(&pid));
            front.expect("a known front application").element_window = None;
        }
        self.made(Move::FocusRecord(target.window));
        !refused
    }

    fn key_window_records(&mut self, target: KeyTarget) -> bool {
        let accepted = self.move_key(target);
        self.made(Move::KeyWindow(target.window));
        accepted
    }

    fn focus_window(&mut self, target: KeyTarget) -> bool {
        let accepted = self.move_key(target);
        self.made(Move::AxFocus(target.window));
        accepted
    }

    fn stroke_ended(&mut self) {
        self.strokes_ended += 1;
    }

    fn post(&mut self, pid: u32, events: &[KeyEvent]) -> bool {
        let releases = events.iter().all(|event| !event.down);
        if self.refuse_post || (self.refuse_releases && releases) {
            return false;
        }
        for event in events {
            let window = self.key_window(pid);
            self.received.push((window, *event));
            if let Some((_, what)) = self
                .after_keys
                .take_if(|(count, _)| *count == self.received.len())
            {
                self.happens(what);
            }
        }
        true
    }
}
