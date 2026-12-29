//! The compositor connection: which displays there are, and the border that shows the user the
//! engine is driving. One thread owns it, so a border that no longer goes around every display
//! comes down at once and not at the next call.

mod outputs;
mod pointer;
pub use pointer::Pointer;
type Ready = (bool, Option<Pointer>, bool);
mod state;
mod strip;

use std::os::unix::net::UnixStream;
use std::sync::mpsc::{channel, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use omo_computer_core::backend::{BackendResult, Presence, PRESENCE_UNAVAILABLE};
use omo_computer_core::results::DisplayInfo;
use rustix::event::{poll, PollFd, PollFlags, Timespec};
use wayland_client::{Connection, EventQueue};

use self::state::State;
use crate::link::Link;

pub use self::strip::COLOUR;

/// How long the compositor may take for one thing asked of it.
const PATIENCE: Duration = Duration::from_secs(2);

enum Command {
    /// Show the border; answers whether the compositor put every part of it on a display.
    Raise(Sender<bool>),
    /// Take it down; answers whether it was up.
    Lower(Sender<bool>),
    Quit,
}

pub struct Screens {
    commands: Sender<Command>,
    link: Arc<Link>,
    displays: Arc<Mutex<Vec<DisplayInfo>>>,
    marks: bool,
    thread: Option<JoinHandle<()>>,
}

impl Screens {
    /// Follows the compositor behind `socket`; `None` when it does not answer.
    pub fn connect(
        socket: UnixStream,
        link: &Arc<Link>,
        native: bool,
    ) -> Option<(Self, Option<Pointer>, bool)> {
        let (commands, inbox) = channel();
        let (ready, answer) = channel();
        let displays = Arc::new(Mutex::default());
        let (seen, told) = (Arc::clone(&displays), Arc::clone(link));
        let waker = socket.try_clone().ok()?;
        let thread = std::thread::Builder::new()
            .name("screens".to_owned())
            .spawn(move || run(socket, &inbox, &ready, &seen, &told, native))
            .ok()?;
        let Ok((marks, pointer, keyboard)) = answer.recv_timeout(PATIENCE) else {
            // Ends the thread's read, so nothing is left waiting on a compositor that hangs.
            let _ = waker.shutdown(std::net::Shutdown::Both);
            let _ = thread.join();
            return None;
        };
        Some((
            Self {
                commands,
                link: Arc::clone(link),
                displays,
                marks,
                thread: Some(thread),
            },
            pointer,
            keyboard,
        ))
    }

    #[must_use]
    pub fn displays(&self) -> Vec<DisplayInfo> {
        let displays = self.displays.lock();
        displays.unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// Whether this compositor lets a program keep a mark above every window.
    #[must_use]
    pub const fn can_mark(&self) -> bool {
        self.marks
    }

    fn ask<T>(&self, command: impl FnOnce(Sender<T>) -> Command) -> Option<T> {
        let (answer, result) = channel();
        self.commands.send(command(answer)).ok()?;
        self.link.wake();
        result.recv_timeout(PATIENCE * 2).ok()
    }

    /// Whether the border is up on every display.
    #[must_use]
    pub fn raise(&self) -> bool {
        self.ask(Command::Raise) == Some(true)
    }

    /// Takes the border down and answers whether it was up; `None` when the compositor did not
    /// confirm it.
    pub fn lower(&self) -> Option<bool> {
        self.ask(Command::Lower)
    }
}

/// The border as the session shows and hides it.
pub struct Border(pub Arc<Screens>);

impl Presence for Border {
    fn show(&mut self) -> BackendResult<()> {
        self.0.raise().then_some(()).ok_or(PRESENCE_UNAVAILABLE)
    }

    fn hide(&mut self) -> BackendResult<()> {
        self.0.lower().map(|_| ()).ok_or(PRESENCE_UNAVAILABLE)
    }
}

impl Drop for Screens {
    fn drop(&mut self) {
        let _ = self.commands.send(Command::Quit);
        self.link.wake();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run(
    socket: UnixStream,
    inbox: &Receiver<Command>,
    ready: &Sender<Ready>,
    displays: &Mutex<Vec<DisplayInfo>>,
    link: &Link,
    native: bool,
) {
    let publish = |state: &State| {
        *displays.lock().unwrap_or_else(PoisonError::into_inner) = state.layout().to_vec();
    };
    let Some((mut queue, mut state)) = open(socket, native) else {
        return;
    };
    publish(&state);
    if ready
        .send((state.can_mark(), state.pointer.take(), state.keyboard))
        .is_err()
    {
        return;
    }
    loop {
        let changed = state.take_layout_change();
        if changed {
            publish(&state);
            link.update(|shared| shared.screen_changed = true);
        }
        if changed || state.lost_a_strip() {
            state.lower();
        }
        match inbox.try_recv() {
            Ok(Command::Raise(answer)) => {
                let up = raise(&mut queue, &mut state);
                if answer.send(up).is_err() || !up {
                    state.lower();
                }
                continue;
            }
            Ok(Command::Lower(answer)) => {
                let marked = state.is_marked();
                state.lower();
                if !marked || queue.roundtrip(&mut state).is_ok() {
                    let _ = answer.send(marked);
                }
                continue;
            }
            Ok(Command::Quit) | Err(TryRecvError::Disconnected) => break,
            Err(TryRecvError::Empty) => {}
        }
        if step(&mut queue, &mut state, Some(link), None).is_none() {
            // The compositor is gone, and with it the displays and every border.
            state.forget();
            publish(&state);
            link.update(|shared| shared.screen_changed = true);
            return;
        }
    }
    state.lower();
    let _ = queue.flush();
}

fn open(socket: UnixStream, native: bool) -> Option<(EventQueue<State>, State)> {
    let connection = Connection::from_socket(socket).ok()?;
    let mut queue = connection.new_event_queue();
    let mut state = State::new(&connection, &queue.handle(), native);
    // The first answer lists what there is, the second describes it.
    queue.roundtrip(&mut state).ok()?;
    state.describe_outputs();
    queue.roundtrip(&mut state).ok()?;
    state.take_layout_change();
    Some((queue, state))
}

fn raise(queue: &mut EventQueue<State>, state: &mut State) -> bool {
    if state.is_marked() {
        return state.is_up();
    }
    if !state.raise() {
        return false;
    }
    let deadline = Instant::now() + PATIENCE;
    while !state.is_up() {
        let Some(left) = deadline.checked_duration_since(Instant::now()) else {
            return false;
        };
        if state.lost_a_strip() || step(queue, state, None, Some(left)).is_none() {
            return false;
        }
    }
    true
}

/// Handles what the compositor sent, waiting for it, or for `link`'s wake-up, when there is
/// nothing yet. `None` when the connection is over.
fn step(
    queue: &mut EventQueue<State>,
    state: &mut State,
    link: Option<&Link>,
    limit: Option<Duration>,
) -> Option<()> {
    if queue.dispatch_pending(state).ok()? > 0 {
        return Some(());
    }
    queue.flush().ok()?;
    let Some(read) = queue.prepare_read() else {
        return Some(());
    };
    let heard = {
        let socket = read.connection_fd();
        let woken = link.map(Link::woken);
        let mut fds = vec![PollFd::from_borrowed_fd(socket, PollFlags::IN)];
        fds.extend(woken.map(|fd| PollFd::from_borrowed_fd(fd, PollFlags::IN)));
        let limit = limit.and_then(|limit| Timespec::try_from(limit).ok());
        match poll(&mut fds, limit.as_ref()) {
            Ok(_) | Err(rustix::io::Errno::INTR) => {}
            Err(_) => return None,
        }
        fds.first().is_some_and(|fd| !fd.revents().is_empty())
    };
    if let Some(link) = link {
        link.clear_wake();
    }
    if heard {
        match read.read() {
            Ok(_) => {}
            Err(wayland_client::backend::WaylandError::Io(error))
                if error.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(_) => return None,
        }
    }
    queue.dispatch_pending(state).ok()?;
    Some(())
}
