//! The sway IPC client: `i3-ipc` framing over `$SWAYSOCK`, `GET_TREE` and
//! the event subscription the stop path uses. One round trip is bounded, so a stuck
//! compositor cannot hang input; the event socket is read without blocking, so a poll never
//! waits, and a frame that started has a bounded grace to complete.

pub mod listing;
pub mod stop;
use std::fmt;
use std::io::{ErrorKind, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::EngineCode;
use omo_computer_core::listing::Rect as LogicalRect;
use serde::Deserialize;

const MAGIC: &[u8; 6] = b"i3-ipc";
const HEADER: usize = 14;
/// Bound on one IPC round trip, so a stuck compositor cannot hang input.
const IPC_TIMEOUT: Duration = Duration::from_secs(2);
/// Bound on one reply; a `get_tree` reply is a few KiB per window.
const REPLY_LIMIT: usize = 16 * 1024 * 1024;
const CHUNK: usize = 16 * 1024;
/// Three safety heartbeats bound a started frame, matching stop-path liveness admission.
const COMPLETION_GRACE: Duration =
    Duration::from_millis(3 * omo_computer_safety::timing::HEARTBEAT_INTERVAL_MS);

pub(crate) mod message {
    pub(crate) const SUBSCRIBE: u32 = 2;
    pub(crate) const GET_TREE: u32 = 4;
}

#[cfg(test)]
pub(crate) mod event {
    /// sway marks event replies with this bit.
    pub(crate) const EVENT_BIT: u32 = 0x8000_0000;
    /// Sent whenever a binding executes.
    pub(crate) const BINDING: u32 = EVENT_BIT | 0x0000_0005;
}

/// A failed exchange with the compositor, as text for the engine log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SwayError(pub String);

impl fmt::Display for SwayError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SwayError {}

/// One request/reply exchange with the compositor, over a cloned stream so a read-only
/// holder of the socket can ask too.
pub trait SwayIpc: Send {
    /// # Errors
    /// Transport, framing or timeout failure of the round trip.
    fn round_trip(&self, kind: u32, payload: &[u8]) -> Result<Vec<u8>, SwayError>;
}

/// The refusal a listing or capture reads a failed exchange as.
pub(crate) fn transport(error: &SwayError) -> Refusal {
    let _ = writeln!(std::io::stderr(), "omo-computer-backend-wayland: {error}");
    Refusal::bare(EngineCode::CaptureFailed)
}

fn configure(stream: &UnixStream) -> Result<(), SwayError> {
    stream
        .set_read_timeout(Some(IPC_TIMEOUT))
        .and_then(|()| stream.set_write_timeout(Some(IPC_TIMEOUT)))
        .map_err(|error| SwayError(format!("sway IPC timeout: {error}")))
}

fn frame(kind: u32, payload: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(HEADER + payload.len());
    bytes.extend_from_slice(MAGIC);
    bytes.extend_from_slice(
        &u32::try_from(payload.len())
            .unwrap_or(u32::MAX)
            .to_le_bytes(),
    );
    bytes.extend_from_slice(&kind.to_le_bytes());
    bytes.extend_from_slice(payload);
    bytes
}

fn payload_length(header: &[u8; HEADER], what: &str) -> Result<usize, SwayError> {
    if header[..6] != *MAGIC {
        return Err(SwayError(format!("sway IPC {what} lost its i3-ipc magic")));
    }
    let length = u32::from_le_bytes(header[6..10].try_into().expect("four bytes")) as usize;
    if length > REPLY_LIMIT {
        return Err(SwayError(format!(
            "sway IPC {what} of {length} bytes is over the {REPLY_LIMIT} byte limit"
        )));
    }
    Ok(length)
}

/// A blocking connection for request/reply exchanges.
#[derive(Debug)]
pub struct SwaySocket {
    stream: UnixStream,
}

impl SwaySocket {
    pub fn same_compositor(&self, display: &UnixStream) -> bool {
        use rustix::net::sockopt::socket_peercred;
        matches!((socket_peercred(&self.stream),socket_peercred(display)), (Ok(a),Ok(b)) if a.pid == b.pid && a.uid == b.uid)
    }

    /// # Errors
    /// The socket at `path` cannot be connected or configured.
    pub(crate) fn connect(path: &Path) -> Result<Self, SwayError> {
        let stream = UnixStream::connect(path)
            .map_err(|error| SwayError(format!("sway IPC {}: {error}", path.display())))?;
        configure(&stream)?;
        Ok(Self { stream })
    }
}

impl SwayIpc for SwaySocket {
    fn round_trip(&self, kind: u32, payload: &[u8]) -> Result<Vec<u8>, SwayError> {
        let mut stream = self
            .stream
            .try_clone()
            .map_err(|error| SwayError(format!("sway IPC socket: {error}")))?;
        stream
            .write_all(&frame(kind, payload))
            .and_then(|()| stream.flush())
            .map_err(|error| SwayError(format!("sway IPC write: {error}")))?;
        let mut header = [0u8; HEADER];
        stream
            .read_exact(&mut header)
            .map_err(|error| SwayError(format!("sway IPC header: {error}")))?;
        let length = payload_length(&header, "reply")?;
        let mut reply = vec![0u8; length];
        stream
            .read_exact(&mut reply)
            .map_err(|error| SwayError(format!("sway IPC reply: {error}")))?;
        Ok(reply)
    }
}

/// A subscribed connection read without blocking: every poll takes the frames that arrived
/// since the last one, and a frame split across reads completes when its rest arrives. A
/// frame that started has [`COMPLETION_GRACE`] to complete, and a socket that failed reports
/// it only once every whole frame it had buffered went out, so a stop already on the wire is
/// never lost to the closure.
pub(crate) struct EventsSocket {
    stream: UnixStream,
    pending: Vec<u8>,
    /// When the bytes still buffered first formed an incomplete frame.
    incomplete_since: Option<Instant>,
    /// The transport or framing failure the socket hit, reported once nothing is left to deliver.
    failure: Option<SwayError>,
    now: fn() -> Instant,
}

impl EventsSocket {
    /// Connects to `path`, subscribes to `events` and leaves the socket non-blocking.
    ///
    /// # Errors
    /// The socket cannot be connected, the subscription is refused, or the socket cannot be
    /// made non-blocking.
    pub(crate) fn subscribe(path: &Path, events: &[&str]) -> Result<Self, SwayError> {
        let socket = SwaySocket::connect(path)?;
        subscribe(&socket, events)?;
        socket
            .stream
            .set_nonblocking(true)
            .map_err(|error| SwayError(format!("sway IPC event socket: {error}")))?;
        Ok(Self {
            stream: socket.stream,
            pending: Vec::new(),
            incomplete_since: None,
            failure: None,
            now: Instant::now,
        })
    }

    /// Reads the clock `now` instead of the system one, so a test passes time without sleeping.
    #[cfg(test)]
    pub(crate) fn with_clock(mut self, now: fn() -> Instant) -> Self {
        self.now = now;
        self
    }

    /// The event payloads that arrived since the last call; a partial frame stays buffered.
    /// Whole frames already buffered are delivered before any failure is reported.
    ///
    /// # Errors
    /// The compositor closed the socket or the framing broke, once nothing is left to deliver;
    /// a frame that started and did not complete within [`COMPLETION_GRACE`].
    pub(crate) fn drain(&mut self) -> Result<Vec<Vec<u8>>, SwayError> {
        let mut chunk = vec![0u8; CHUNK];
        while self.failure.is_none() {
            match self.stream.read(&mut chunk) {
                Ok(0) => {
                    self.failure = Some(SwayError("sway IPC socket closed".to_owned()));
                }
                Ok(count) => self.pending.extend_from_slice(&chunk[..count]),
                Err(error) if error.kind() == ErrorKind::WouldBlock => break,
                Err(error) => {
                    self.failure = Some(SwayError(format!("sway IPC event: {error}")));
                }
            }
        }
        let frames = self.take_frames();
        if self.pending.is_empty() {
            self.incomplete_since = None;
            return match &self.failure {
                Some(failure) if frames.is_empty() => Err(failure.clone()),
                _ => Ok(frames),
            };
        }
        if !frames.is_empty() {
            self.incomplete_since = Some((self.now)());
            return Ok(frames);
        }
        if let Some(failure) = &self.failure {
            return Err(failure.clone());
        }
        let since = self.incomplete_since.get_or_insert_with(self.now);
        if (self.now)().saturating_duration_since(*since) >= COMPLETION_GRACE {
            let error = SwayError("sway IPC event never completed".to_owned());
            self.failure = Some(error.clone());
            return Err(error);
        }
        Ok(frames)
    }

    /// Splits off the whole frames at the front of the buffer; an incomplete one stays buffered
    /// and one whose header broke the framing fails the socket.
    fn take_frames(&mut self) -> Vec<Vec<u8>> {
        let mut frames = Vec::new();
        while self.pending.len() >= HEADER {
            let header: [u8; HEADER] = self.pending[..HEADER]
                .try_into()
                .expect("the header length");
            match payload_length(&header, "event") {
                Ok(length) if self.pending.len() >= HEADER + length => {
                    frames.push(self.pending[HEADER..HEADER + length].to_vec());
                    self.pending.drain(..HEADER + length);
                }
                Ok(_) => break,
                Err(error) => {
                    self.failure = Some(error);
                    break;
                }
            }
        }
        frames
    }
}

/// # Errors
/// The subscription reply cannot be read or is refused.
pub(crate) fn subscribe(ipc: &dyn SwayIpc, events: &[&str]) -> Result<(), SwayError> {
    let payload = serde_json::to_vec(events)
        .map_err(|error| SwayError(format!("sway SUBSCRIBE payload: {error}")))?;
    let reply = ipc.round_trip(message::SUBSCRIBE, &payload)?;
    let outcome: CommandOutcome = serde_json::from_slice(&reply)
        .map_err(|error| SwayError(format!("sway SUBSCRIBE reply: {error}")))?;
    if outcome.success {
        Ok(())
    } else {
        Err(SwayError(format!(
            "sway refused to subscribe to {events:?}"
        )))
    }
}

#[derive(Debug, Deserialize)]
struct CommandOutcome {
    #[serde(default)]
    success: bool,
}

/// # Errors
/// [`Refusal::bare(EngineCode::CaptureFailed)`] when the reply cannot be read or parsed.
pub(crate) fn tree(ipc: &dyn SwayIpc) -> BackendResult<SwayNode> {
    let reply = ipc
        .round_trip(message::GET_TREE, b"")
        .map_err(|error| transport(&error))?;
    serde_json::from_slice(&reply)
        .map_err(|error| transport(&SwayError(format!("sway GET_TREE reply: {error}"))))
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
pub(crate) struct Rect {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: i32,
    pub(crate) height: i32,
}

impl Rect {
    /// `0,0 1x1`-style geometry `grim -g` takes.
    #[must_use]
    pub(crate) fn grim_geometry(&self) -> String {
        format!("{},{} {}x{}", self.x, self.y, self.width, self.height)
    }

    pub(crate) fn logical(&self) -> LogicalRect {
        LogicalRect {
            x: f64::from(self.x),
            y: f64::from(self.y),
            width: f64::from(self.width.max(0)),
            height: f64::from(self.height.max(0)),
        }
    }
}

/// EWMH-style properties an XWayland leaf carries.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct WindowProperties {
    #[serde(default)]
    pub(crate) class: Option<String>,
}

/// One node of the `GET_TREE` reply; the fields the backend reads.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct SwayNode {
    pub(crate) id: i64,
    #[serde(rename = "type")]
    pub(crate) node_type: String,
    #[serde(default)]
    pub(crate) name: Option<String>,
    #[serde(default)]
    pub(crate) app_id: Option<String>,
    #[serde(default)]
    pub(crate) focused: bool,
    #[serde(default)]
    pub(crate) visible: Option<bool>,
    #[serde(default)]
    pub(crate) pid: Option<i64>,
    pub(crate) rect: Rect,
    #[serde(default)]
    pub(crate) nodes: Vec<SwayNode>,
    #[serde(default)]
    pub(crate) floating_nodes: Vec<SwayNode>,
    /// The X11 window id when the leaf is an XWayland client.
    #[serde(default)]
    pub(crate) window: Option<i64>,
    #[serde(default)]
    pub(crate) window_properties: Option<WindowProperties>,
}

/// One window leaf of the sway tree, with the output and workspace holding it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SwayWindow {
    pub(crate) id: String,
    pub(crate) title: String,
    /// The Wayland `app_id`, else the XWayland `WM_CLASS`.
    pub(crate) app: Option<String>,
    pub(crate) pid: Option<u32>,
    pub(crate) rect: Rect,
    pub(crate) focused: bool,
    pub(crate) visible: Option<bool>,
    pub(crate) output: Option<String>,
    pub(crate) workspace: Option<String>,
    /// The X11 window id of an XWayland leaf.
    pub(crate) xid: Option<u32>,
}

impl SwayNode {
    fn children(&self) -> impl Iterator<Item = &SwayNode> {
        self.nodes.iter().chain(self.floating_nodes.iter())
    }

    /// A leaf container that owns a window: a `con` or a floating `floating_con` with no child
    /// containers, and either an `app_id` (a Wayland client) or an X11 `window` id (an
    /// XWayland client).
    fn is_window(&self) -> bool {
        matches!(self.node_type.as_str(), "con" | "floating_con")
            && self.nodes.is_empty()
            && self.floating_nodes.is_empty()
            && (self.app_id.is_some() || self.window.is_some())
    }

    fn collect(
        &self,
        output: Option<&str>,
        workspace: Option<&str>,
        windows: &mut Vec<SwayWindow>,
    ) {
        let (own, own_workspace) = match self.node_type.as_str() {
            "output" => (self.name.as_deref(), workspace),
            "workspace" => (output, self.name.as_deref()),
            _ => (output, workspace),
        };
        if self.is_window() {
            let class = self
                .window_properties
                .as_ref()
                .and_then(|props| props.class.clone());
            windows.push(SwayWindow {
                id: self.id.to_string(),
                title: self.name.clone().unwrap_or_default(),
                app: self.app_id.clone().or(class),
                pid: self.pid.and_then(|pid| u32::try_from(pid).ok()),
                rect: self.rect,
                focused: self.focused,
                visible: self.visible,
                output: own.map(str::to_owned),
                workspace: own_workspace.map(str::to_owned),
                xid: self.window.and_then(|window| u32::try_from(window).ok()),
            });
        }
        for child in self.children() {
            child.collect(own, own_workspace, windows);
        }
    }

    /// Every window leaf, in the compositor's order; which one is focused is each leaf's own.
    #[must_use]
    pub(crate) fn windows(&self) -> Vec<SwayWindow> {
        let mut windows = Vec::new();
        self.collect(None, None, &mut windows);
        windows
    }

    /// The subtree node whose id matches, when it is a window leaf.
    #[must_use]
    pub(crate) fn find(&self, id: &str) -> Option<&SwayNode> {
        if self.id.to_string() == id {
            return self.is_window().then_some(self);
        }
        self.children().find_map(|child| child.find(id))
    }
}

#[cfg(test)]
mod tests {
    use omo_computer_core::backend::Refusal;
    use omo_computer_core::error::EngineCode;
    use omo_computer_safety::timing::HEARTBEAT_INTERVAL_MS;

    use super::*;
    use crate::peers::sway::{sway_frame, FakeSway, FakeSwayIpc, TREE_JSON};

    #[test]
    fn the_tree_lists_wayland_and_xwayland_windows() {
        let tree: SwayNode = serde_json::from_str(TREE_JSON).expect("tree");
        let windows = tree.windows();
        assert_eq!(windows.len(), 2);
        let notes = &windows[0];
        assert_eq!(
            (
                notes.id.as_str(),
                notes.app.as_deref(),
                notes.title.as_str()
            ),
            ("12", Some("notes"), "notes: todo.txt")
        );
        assert_eq!(
            (notes.pid, notes.focused, notes.workspace.as_deref()),
            (Some(2468), true, Some("1"))
        );
        assert_eq!(notes.xid, None, "a Wayland client carries no X11 window id");
        let floating = &windows[1];
        assert_eq!(
            (floating.id.as_str(), floating.app.as_deref(), floating.xid),
            ("15", Some("XFloat"), Some(4194304)),
            "an XWayland leaf answers its WM_CLASS as the app and its window id"
        );
        assert_eq!(
            (floating.output.as_deref(), floating.workspace.as_deref()),
            (Some("FIXTURE-1"), Some("1"))
        );
    }

    #[test]
    fn find_locates_a_window_leaf_anywhere_in_the_tree() {
        let tree: SwayNode = serde_json::from_str(TREE_JSON).expect("tree");
        assert_eq!(
            tree.find("12").map(|node| node.app_id.as_deref()),
            Some(Some("notes"))
        );
        assert_eq!(tree.find("15").map(|node| node.window), Some(Some(4194304)));
        assert!(
            tree.find("11").is_none(),
            "a workspace is not a window leaf"
        );
        assert!(tree.find("1").is_none(), "nor is the root");
        assert!(tree.find("99").is_none());
    }

    #[test]
    fn subscribe_sends_the_event_list_and_refuses_a_refused_subscription() {
        let ipc = FakeSwayIpc::default();
        subscribe(&ipc, &["binding"]).expect("subscribed");
        assert_eq!(
            ipc.requests(),
            vec![(message::SUBSCRIBE, br#"["binding"]"#.to_vec())]
        );
        let refused = FakeSwayIpc::default().with_reply(
            message::SUBSCRIBE,
            br#"{"success": false, "error": "invalid event"}"#.to_vec(),
        );
        let _ = subscribe(&refused, &["binding"]).expect_err("refused");
    }

    #[test]
    fn the_socket_round_trips_framing_against_a_fake_sway() {
        let sway = FakeSway::start();
        let socket = SwaySocket::connect(&sway.path).expect("connected");
        let tree = tree(&socket).expect("tree over the socket");
        assert_eq!(tree.windows().len(), 2);
        assert_eq!(sway.requests(), vec![message::GET_TREE]);
    }

    #[test]
    fn a_missing_socket_fails_to_connect() {
        let dir = tempfile::tempdir().expect("tempdir");
        let error = SwaySocket::connect(&dir.path().join("missing.sock")).expect_err("no socket");
        let refusal = transport(&error);
        assert_eq!(refusal, Refusal::bare(EngineCode::CaptureFailed));
    }

    fn subscribed(sway: &FakeSway) -> EventsSocket {
        let mut socket = EventsSocket::subscribe(&sway.path, &["binding"]).expect("subscribed");
        socket.drain().expect("no frames yet");
        assert_eq!(sway.subscribed_to().as_deref(), Some(r#"["binding"]"#));
        socket
    }

    #[test]
    fn the_event_socket_delivers_complete_frames_and_nothing_on_a_wake() {
        let sway = FakeSway::start();
        let mut socket = subscribed(&sway);
        assert!(socket.drain().expect("a wake with no bytes").is_empty());
        sway.send_binding_event(r#"{"change":"run"}"#);
        sway.send_raw(&sway_frame(
            event::BINDING,
            br#"{"change":"run","second":true}"#,
        ));
        let frames = socket.drain().expect("frames");
        assert_eq!(
            frames,
            vec![
                br#"{"change":"run"}"#.to_vec(),
                br#"{"change":"run","second":true}"#.to_vec()
            ],
            "one frame per event, in arrival order"
        );
        assert!(socket.drain().expect("drained").is_empty());
    }

    #[test]
    fn a_split_event_stays_buffered_until_its_rest_arrives() {
        let sway = FakeSway::start();
        let mut socket = subscribed(&sway).with_clock(test_now);
        let frame = sway_frame(event::BINDING, br#"{"binding":{"symbol":"Escape"}}"#);
        sway.send_raw(&frame[..9]);
        assert!(
            socket.drain().expect("a split header").is_empty(),
            "never a partial frame"
        );
        advance(Duration::from_millis(HEARTBEAT_INTERVAL_MS));
        sway.send_raw(&frame[9..40]);
        assert!(socket
            .drain()
            .expect("a header without its whole payload")
            .is_empty());
        advance(Duration::from_millis(HEARTBEAT_INTERVAL_MS));
        sway.send_raw(&frame[40..]);
        assert_eq!(
            socket.drain().expect("completed"),
            vec![br#"{"binding":{"symbol":"Escape"}}"#.to_vec()]
        );
    }

    #[test]
    fn a_frame_with_a_bad_magic_or_over_the_limit_refuses() {
        let sway = FakeSway::start();
        let mut socket = subscribed(&sway);
        sway.send_raw(b"i3-ipX\x02\x00\x00\x00\x05\x00\x00\x80{}");
        let _ = socket.drain().expect_err("bad magic");

        let mut socket = subscribed(&sway);
        let mut oversize = b"i3-ipc".to_vec();
        oversize.extend_from_slice(&u32::MAX.to_le_bytes());
        oversize.extend_from_slice(&event::BINDING.to_le_bytes());
        sway.send_raw(&oversize);
        let _ = socket.drain().expect_err("oversize");
    }

    #[test]
    fn a_closed_event_socket_reports_the_compositor_gone() {
        let sway = FakeSway::start();
        let mut socket = subscribed(&sway);
        sway.close_subscriber();
        socket.drain().expect_err("closed");
    }

    thread_local! {
        static CLOCK: std::cell::Cell<Instant> = std::cell::Cell::new(Instant::now());
    }

    fn test_now() -> Instant {
        CLOCK.get()
    }

    fn advance(by: Duration) {
        CLOCK.with(|clock| clock.set(clock.get() + by));
    }

    #[test]
    fn a_complete_frame_before_the_socket_closes_is_delivered_before_the_closure() {
        let sway = FakeSway::start();
        let mut socket = subscribed(&sway);
        sway.send_binding_event(r#"{"change":"run"}"#);
        sway.close_subscriber();
        assert_eq!(
            socket
                .drain()
                .expect("the frame that arrived before the closure"),
            vec![br#"{"change":"run"}"#.to_vec()]
        );
        socket.drain().expect_err("then the closure");
    }

    #[test]
    fn a_split_header_fails_after_three_heartbeat_intervals() {
        let sway = FakeSway::start();
        let mut socket = subscribed(&sway).with_clock(test_now);
        sway.send_raw(b"i3-ipc");
        assert!(socket
            .drain()
            .expect("half a header is not a frame yet")
            .is_empty());
        advance(Duration::from_millis(2 * HEARTBEAT_INTERVAL_MS));
        assert!(socket
            .drain()
            .expect("within two heartbeats the frame may still complete")
            .is_empty());
        advance(Duration::from_millis(HEARTBEAT_INTERVAL_MS));
        let error = socket
            .drain()
            .expect_err("a frame that started never completed");
        assert_eq!(
            socket.drain().expect_err("and it stays failed").0,
            error.0,
            "the bytes are not re-read as a new frame"
        );
    }

    #[test]
    fn a_header_without_its_payload_fails_after_three_heartbeat_intervals() {
        let sway = FakeSway::start();
        let mut socket = subscribed(&sway).with_clock(test_now);
        let frame = sway_frame(event::BINDING, br#"{"change":"run"}"#);
        sway.send_raw(&frame[..HEADER]);
        for _ in 0..3 {
            assert!(socket
                .drain()
                .expect("a header alone is never a frame")
                .is_empty());
            advance(Duration::from_millis(HEARTBEAT_INTERVAL_MS));
        }
        socket.drain().expect_err("the payload never arrived");
    }
}
