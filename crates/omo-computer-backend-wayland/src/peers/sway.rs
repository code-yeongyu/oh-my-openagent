//! Scripted desktop tools and a private sway IPC server.

use std::collections::VecDeque;
use std::io::{Read as _, Write as _};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use crate::backend::command::{CommandRunner, RunFailure, SpawnedChild};
use crate::sway::{self, SwayIpc};

/// A tree shaped like sway's `GET_TREE` reply: one output, one workspace, a focused Wayland
/// client (a `con` leaf) and a floating XWayland client (a `floating_con` leaf).
pub(crate) const TREE_JSON: &str = r#"{
  "id": 1, "name": "root", "type": "root", "border": "none", "layout": "splith",
  "rect": { "x": 0, "y": 0, "width": 1600, "height": 1000 }, "focused": false,
  "nodes": [
    {
      "id": 13, "name": "FIXTURE-1", "type": "output", "focused": false,
      "rect": { "x": 0, "y": 0, "width": 1600, "height": 1000 },
      "nodes": [
        {
          "id": 11, "name": "1", "type": "workspace", "focused": false,
          "rect": { "x": 0, "y": 0, "width": 1600, "height": 1000 },
          "nodes": [
            {
              "id": 12, "name": "notes: todo.txt", "type": "con", "app_id": "notes", "shell": "xdg_shell",
              "focused": true, "visible": true, "pid": 2468, "window": null, "window_properties": null,
              "rect": { "x": 20, "y": 56, "width": 1560, "height": 924 },
              "nodes": [], "floating_nodes": []
            }
          ],
          "floating_nodes": [
            {
              "id": 15, "name": "floaty", "type": "floating_con", "app_id": null, "shell": "xwayland",
              "focused": false, "visible": true, "pid": 999, "window": 4194304,
              "window_properties": { "class": "XFloat", "instance": "xfloat", "title": "floaty" },
              "rect": { "x": 100, "y": 100, "width": 400, "height": 300 },
              "nodes": [], "floating_nodes": []
            }
          ]
        }
      ],
      "floating_nodes": []
    }
  ],
  "floating_nodes": []
}"#;

/// The command runner the tests drive: records every invocation and replays queued
/// outcomes, including scripted spawned children.
pub(crate) struct FakeRunner {
    calls: Mutex<Vec<(String, Vec<String>)>>,
    replies: Mutex<VecDeque<Result<Vec<u8>, RunFailure>>>,
    spawn_refused: Mutex<bool>,
    /// Children waiting to be spawned, in queue order.
    children: Mutex<VecDeque<Arc<Mutex<FakeChildInner>>>>,
    /// Every child handed out by `spawn`, in spawn order.
    spawned_children: Arc<Mutex<Vec<Arc<Mutex<FakeChildInner>>>>>,
    spawned: Arc<Mutex<Vec<Vec<String>>>>,
}

impl FakeRunner {
    pub(crate) fn new(replies: Vec<Result<Vec<u8>, RunFailure>>) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            replies: Mutex::new(replies.into()),
            spawn_refused: Mutex::new(false),
            children: Mutex::new(VecDeque::new()),
            spawned_children: Arc::default(),
            spawned: Arc::default(),
        }
    }

    pub fn recorder(&self) -> Self {
        Self {
            spawned: Arc::clone(&self.spawned),
            spawned_children: Arc::clone(&self.spawned_children),
            ..Self::new(vec![])
        }
    }

    /// Makes every `spawn` fail as wtype were missing.
    pub(crate) fn refuse_spawn(&mut self) {
        *self.spawn_refused.lock().unwrap() = true;
    }

    /// Queues one spawned child: `None` from `try_wait` until it has been polled
    /// `polls_to_exit` times, then the given exit code.
    pub(crate) fn queue_child(&mut self, polls_to_exit: u32, exit: i32) {
        self.children
            .lock()
            .unwrap()
            .push_back(Arc::new(Mutex::new(FakeChildInner {
                polls_to_exit,
                polls: 0,
                killed: false,
                exit: None,
                scripted_exit: exit,
            })));
    }

    /// The argument vectors of every `spawn`, in order.
    pub(crate) fn spawns(&self) -> Vec<Vec<String>> {
        self.spawned.lock().unwrap().clone()
    }

    /// Every spawned child's final state, in spawn order.
    pub(crate) fn child_states(&self) -> Vec<FakeChildState> {
        self.spawned_children
            .lock()
            .unwrap()
            .iter()
            .map(|state| {
                let inner = state.lock().unwrap();
                FakeChildState {
                    polls: inner.polls,
                    killed: inner.killed,
                    exit: inner.exit.unwrap_or(inner.scripted_exit),
                }
            })
            .collect()
    }

    /// A PNG `grim` would print, filled with one color.
    pub(crate) fn png(width: u32, height: u32, pixel: [u8; 4]) -> Result<Vec<u8>, RunFailure> {
        let image = image::RgbaImage::from_pixel(width, height, image::Rgba(pixel));
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .expect("encode png");
        Ok(bytes.into_inner())
    }

    /// wtype's usage failure when it is run with no arguments.
    pub(crate) fn usage() -> Result<Vec<u8>, RunFailure> {
        Err(RunFailure::Exit {
            program: "wtype".to_owned(),
            code: 1,
            stderr: "Usage: wtype <text-to-type>".to_owned(),
        })
    }

    pub(crate) fn calls(&self) -> Vec<(String, Vec<String>)> {
        self.calls.lock().unwrap().clone()
    }

    /// The argument vectors of every `program` invocation, in order.
    pub(crate) fn args_of(&self, program: &str) -> Vec<Vec<String>> {
        self.calls()
            .into_iter()
            .filter(|(invoked, _)| invoked == program)
            .map(|(_, args)| args)
            .collect()
    }
}

impl CommandRunner for FakeRunner {
    fn run(&mut self, program: &str, args: &[String]) -> Result<Vec<u8>, RunFailure> {
        self.calls
            .lock()
            .unwrap()
            .push((program.to_owned(), args.to_vec()));
        self.replies
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(Vec::new()))
    }

    fn spawn(
        &mut self,
        program: &str,
        args: &[String],
    ) -> Result<Box<dyn SpawnedChild>, RunFailure> {
        self.calls
            .lock()
            .unwrap()
            .push((program.to_owned(), args.to_vec()));
        if *self.spawn_refused.lock().unwrap() {
            return Err(RunFailure::Spawn(program.to_owned()));
        }
        self.spawned.lock().unwrap().push(args.to_vec());
        let state = self
            .children
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| {
                Arc::new(Mutex::new(FakeChildInner {
                    polls_to_exit: 1,
                    polls: 0,
                    killed: false,
                    exit: None,
                    scripted_exit: 0,
                }))
            });
        self.spawned_children
            .lock()
            .unwrap()
            .push(Arc::clone(&state));
        Ok(Box::new(FakeChild { state }))
    }
}

/// What a scripted child ended up doing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FakeChildState {
    pub(crate) polls: u32,
    pub(crate) killed: bool,
    pub(crate) exit: i32,
}

/// A scripted child: exits after `polls_to_exit` `try_wait` calls, or when killed.
pub(crate) struct FakeChild {
    state: Arc<Mutex<FakeChildInner>>,
}

struct FakeChildInner {
    polls_to_exit: u32,
    polls: u32,
    killed: bool,
    exit: Option<i32>,
    scripted_exit: i32,
}

impl SpawnedChild for FakeChild {
    fn try_wait(&mut self) -> std::io::Result<Option<i32>> {
        let mut inner = self.state.lock().unwrap();
        inner.polls = inner.polls.saturating_add(1);
        if inner.exit.is_some() || inner.polls >= inner.polls_to_exit {
            Ok(inner.exit.or(Some(inner.scripted_exit)))
        } else {
            Ok(None)
        }
    }

    fn kill(&mut self) {
        let mut inner = self.state.lock().unwrap();
        inner.killed = true;
        inner.exit = Some(1);
    }
}

type IpcLog = Arc<Mutex<Vec<(u32, Vec<u8>)>>>;
type ScriptedReplies = Vec<(u32, Vec<u8>)>;

/// The in-memory sway IPC: replies with the fixtures or scripted replies, records requests.
#[derive(Clone, Default)]
pub(crate) struct FakeSwayIpc {
    requests: IpcLog,
    replies: Arc<Mutex<ScriptedReplies>>,
}

impl FakeSwayIpc {
    /// Scripts the reply of every later `kind` request, replacing the built-in fixture.
    pub(crate) fn with_reply(self, kind: u32, reply: Vec<u8>) -> Self {
        self.replies.lock().unwrap().push((kind, reply));
        self
    }

    pub(crate) fn requests(&self) -> Vec<(u32, Vec<u8>)> {
        self.requests.lock().unwrap().clone()
    }
}

impl SwayIpc for FakeSwayIpc {
    fn round_trip(&self, kind: u32, payload: &[u8]) -> Result<Vec<u8>, sway::SwayError> {
        self.requests.lock().unwrap().push((kind, payload.to_vec()));
        let scripted = self
            .replies
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|(asked, _)| *asked == kind)
            .map(|(_, reply)| reply.clone());
        let reply = scripted.unwrap_or_else(|| match kind {
            kind if kind == sway::message::GET_TREE => TREE_JSON.as_bytes().to_vec(),
            kind if kind == sway::message::SUBSCRIBE => br#"{"success": true}"#.to_vec(),
            _ => Vec::new(),
        });
        Ok(reply)
    }
}

/// The `i3-ipc` framing of one event, for the raw frames a test feeds a reader.
pub(crate) fn sway_frame(kind: u32, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(14 + payload.len());
    frame.extend_from_slice(b"i3-ipc");
    frame.extend_from_slice(
        &u32::try_from(payload.len())
            .unwrap_or(u32::MAX)
            .to_le_bytes(),
    );
    frame.extend_from_slice(&kind.to_le_bytes());
    frame.extend_from_slice(payload);
    frame
}

fn read_sway_frame(stream: &mut UnixStream) -> Option<(u32, Vec<u8>)> {
    let mut header = [0u8; 14];
    stream.read_exact(&mut header).ok()?;
    let length = u32::from_le_bytes(header[6..10].try_into().expect("four bytes")) as usize;
    let kind = u32::from_le_bytes(header[10..14].try_into().expect("four bytes"));
    let mut payload = vec![0u8; length];
    stream.read_exact(&mut payload).ok()?;
    Some((kind, payload))
}

/// A fake sway IPC socket: answers request/reply connections with the fixtures, and keeps
/// every subscribed connection so a test can push events to the latest.
#[derive(Default)]
struct SwayShared {
    done: std::sync::atomic::AtomicBool,
    requests: Mutex<Vec<u32>>,
    subscribed: Mutex<Option<Vec<u8>>>,
    subscribers: Mutex<Vec<UnixStream>>,
}

pub(crate) struct FakeSway {
    thread: Option<std::thread::JoinHandle<()>>,
    _dir: tempfile::TempDir,
    pub(crate) path: PathBuf,
    shared: Arc<SwayShared>,
}

impl FakeSway {
    pub(crate) fn start() -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("sway-ipc.fake.sock");
        let listener = UnixListener::bind(&path).expect("bind fake sway socket");
        let shared = Arc::new(SwayShared::default());
        let server = Arc::clone(&shared);
        let thread = std::thread::Builder::new()
            .name("fake-sway".to_owned())
            .spawn(move || {
                for client in listener.incoming() {
                    let Ok(mut client) = client else { return };
                    if server.done.load(std::sync::atomic::Ordering::Acquire) {
                        return;
                    }
                    let shared = Arc::clone(&server);
                    std::thread::Builder::new()
                        .name("fake-sway-client".to_owned())
                        .spawn(move || serve(&mut client, &shared))
                        .expect("spawn fake sway client");
                }
            })
            .expect("spawn fake sway");
        Self {
            thread: Some(thread),
            _dir: dir,
            path,
            shared,
        }
    }

    /// The message kinds every connection asked, in arrival order.
    pub(crate) fn requests(&self) -> Vec<u32> {
        self.shared.requests.lock().unwrap().clone()
    }

    /// The events the latest subscriber asked for, once seen.
    pub(crate) fn subscribed_to(&self) -> Option<String> {
        self.shared
            .subscribed
            .lock()
            .unwrap()
            .as_ref()
            .map(|payload| String::from_utf8_lossy(payload).into_owned())
    }

    /// Pushes one binding event to the latest subscriber.
    pub(crate) fn send_binding_event(&self, json: &str) {
        self.send_raw(&sway_frame(sway::event::BINDING, json.as_bytes()));
    }

    /// Writes raw bytes to the latest subscriber - split frames, partial headers, whatever
    /// framing the test wants to feed the reader.
    pub(crate) fn send_raw(&self, bytes: &[u8]) {
        let mut subscribers = self.shared.subscribers.lock().unwrap();
        let client = subscribers.last_mut().expect("a subscriber");
        client.write_all(bytes).expect("write raw frame");
        client.flush().expect("flush raw frame");
    }

    /// Ends the latest subscriber's connection as a compositor exit would: the peer stops
    /// writing, so a reader sees what it buffered and then EOF, and the handle is closed.
    pub(crate) fn close_subscriber(&self) {
        if let Some(client) = self.shared.subscribers.lock().unwrap().pop() {
            let _ = client.shutdown(std::net::Shutdown::Write);
        }
    }
}

fn serve(client: &mut UnixStream, state: &SwayShared) {
    while let Some((kind, payload)) = read_sway_frame(client) {
        state.requests.lock().unwrap().push(kind);
        if kind == sway::message::SUBSCRIBE {
            if let Ok(clone) = client.try_clone() {
                state.subscribers.lock().unwrap().push(clone);
            }
            *state.subscribed.lock().unwrap() = Some(payload);
            let _ = client.write_all(&sway_frame(kind, br#"{"success": true}"#));
            let _ = client.flush();
            // The stored clone is the only remaining handle, so closing it ends the connection.
            return;
        }
        let reply = match kind {
            kind if kind == sway::message::GET_TREE => TREE_JSON.as_bytes().to_vec(),
            _ => Vec::new(),
        };
        let _ = client.write_all(&sway_frame(kind, &reply));
        let _ = client.flush();
    }
}

impl Drop for FakeSway {
    fn drop(&mut self) {
        self.shared
            .done
            .store(true, std::sync::atomic::Ordering::Release);
        if UnixStream::connect(&self.path).is_ok() {
            self.thread.take().unwrap().join().unwrap();
        }
    }
}
