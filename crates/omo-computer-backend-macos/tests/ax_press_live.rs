//! Hosted-macOS acceptance for pressing a button on another Space through the real AX server.
//! `script/qa/computer/probes/hosted-macos-ax-press.ts` puts the conformance fixture behind a
//! second desktop, runs these under the disturbance sentinel and reads the fixture's `pressCount`.
#![cfg(target_os = "macos")]

use std::time::Instant;

use omo_computer_backend_macos::ax::os::Server;
use omo_computer_backend_macos::ax::seam::{
    Attributes, AxServer, AxStatus, AxValue, Element, Listed, Notified, RemoteToken, WindowOwner,
};
use omo_computer_backend_macos::ax::MacAx;
use omo_computer_backend_macos::capture::os::Os;
use omo_computer_backend_macos::capture::placement::SpaceReader;
use omo_computer_backend_macos::capture::Capturer;
use omo_computer_backend_macos::guard::GuardView;
use omo_computer_core::ax::{walk, AxReader, Limits, Slice, SLICE_MS};
use omo_computer_core::backend::{BackendResult, Delivered, Refusal, Semantic, WindowFilter};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Placement;

/// The live server on a Mac whose private token symbols did not resolve.
struct NoTokens(Server);

impl AxServer for NoTokens {
    fn now_ms(&self) -> u64 {
        self.0.now_ms()
    }
    fn is_interrupted(&self) -> bool {
        self.0.is_interrupted()
    }
    fn window_owner(&mut self, number: u32) -> Option<WindowOwner> {
        self.0.window_owner(number)
    }
    fn window(&mut self, pid: u32, number: u32, slice_ms: u64) -> Listed {
        self.0.window(pid, number, slice_ms)
    }
    fn app(&mut self, pid: u32) -> Option<Element> {
        self.0.app(pid)
    }
    fn menu_bar(&mut self, pid: u32) -> Option<Element> {
        self.0.menu_bar(pid)
    }
    fn focused(&mut self, pid: u32, slice_ms: u64) -> Option<Element> {
        self.0.focused(pid, slice_ms)
    }
    fn read(&mut self, element: Element, slice_ms: u64) -> Slice<Option<Attributes>> {
        self.0.read(element, slice_ms)
    }
    fn actions(&mut self, element: Element, slice_ms: u64) -> Slice<Vec<String>> {
        self.0.actions(element, slice_ms)
    }
    fn children(&mut self, of: Element, from: u32, count: u32, ms: u64) -> Slice<Vec<Element>> {
        self.0.children(of, from, count, ms)
    }
    fn poke_role(&mut self, app: Element) {
        self.0.poke_role(app);
    }
    fn observe(&mut self, pid: u32) -> bool {
        self.0.observe(pid)
    }
    fn wait_notification(&mut self, until_ms: u64) -> Option<Notified> {
        self.0.wait_notification(until_ms)
    }
    fn perform(&mut self, element: Element, action: &str) -> AxStatus {
        self.0.perform(element, action)
    }
    fn set(&mut self, element: Element, attribute: &str, value: AxValue) -> AxStatus {
        self.0.set(element, attribute, value)
    }
    fn is_in_page(&mut self, element: Element, slice_ms: u64) -> Option<bool> {
        self.0.is_in_page(element, slice_ms)
    }
    fn process_of_bundle(&mut self, bundle: &str) -> Option<u32> {
        self.0.process_of_bundle(bundle)
    }
    fn is_electron(&mut self, pid: u32) -> bool {
        self.0.is_electron(pid)
    }
    fn remote_token(&mut self) -> Option<&mut dyn RemoteToken> {
        None
    }
}

/// The fixture's document window, required to be on another Space, and the Space each display
/// shows.
fn off_space(capturer: &mut Capturer<Os>, pid: u32) -> (u32, Vec<Option<u64>>) {
    let filter = WindowFilter {
        app: None,
        title: None,
        pid: Some(pid),
    };
    let list = capturer.windows(&filter).expect("listing");
    let mut windows = list
        .windows
        .iter()
        .filter(|w| w.placement == Placement::Other);
    let number = windows
        .next()
        .and_then(|w| w.identity.window_number)
        .unwrap_or_else(|| panic!("no fixture window on another Space: {:?}", list.windows));
    assert!(windows.next().is_none(), "one fixture window: {list:?}");
    let displays = capturer.os_mut().managed_displays().expect("displays");
    let showing = displays.iter().map(|d| d.current).collect();
    (u32::try_from(number).expect("CGWindowID"), showing)
}

fn press<S: AxServer>(ax: &mut MacAx<S>, window: u32) -> BackendResult<Delivered> {
    let root = ax.root(&window.to_string())?;
    let limits = Limits::of(ax);
    let walked = walk(ax, root.node, &limits);
    let button = walked
        .nodes
        .iter()
        .map(|n| &n.read)
        .find(|n| {
            let label = n.title.as_deref().or(n.description.as_deref());
            n.role == "AXButton" && label == Some("Press")
        })
        .and_then(|n| n.handle)
        .unwrap_or_else(|| panic!("no Press button in {:?}", walked.nodes));
    ax.perform(button, &Semantic("press".into()))
}

/// Presses the fixture's button through `server`, prints the measured row and requires the
/// window and every display to stay where they were.
fn measure<S: AxServer>(case: &str, mut server: S) -> BackendResult<Delivered> {
    let pid = std::env::var("OMO_FIXTURE_PID").expect("OMO_FIXTURE_PID");
    let pid = pid.parse().expect("fixture pid");
    let image = std::env::var("PROBE_IMAGE").expect("PROBE_IMAGE");
    let mut capturer = Capturer::<Os>::open(GuardView::default());
    let before = off_space(&mut capturer, pid);
    let listed = server.window(pid, before.0, SLICE_MS);
    let mut ax = MacAx::new(server);
    let start = Instant::now();
    let pressed = press(&mut ax, before.0);
    let elapsed = start.elapsed().as_millis();
    let after = off_space(&mut capturer, pid);
    println!(
        "ROW\t{case}\t{image}\tax_windows={listed:?}\tpress={pressed:?}\tspaces={:?}->{:?}\tms={elapsed}",
        before.1, after.1,
    );
    assert_eq!(after, before, "{case}");
    assert_eq!(listed, Listed::Absent, "{case}: AXWindows");
    pressed
}

#[test]
#[ignore = "needs a hosted macOS desktop with the fixture on another Space"]
fn a_press_reaches_a_window_on_another_space() {
    assert_eq!(
        measure("ax-press-off-space", Server::open(GuardView::default())),
        Ok(Delivered { count: 1, of: 1 })
    );
}

#[test]
#[ignore = "needs a hosted macOS desktop with the fixture on another Space"]
fn without_the_token_step_the_window_is_not_reached() {
    assert_eq!(
        measure(
            "ax-press-off-space-no-token",
            NoTokens(Server::open(GuardView::default()))
        ),
        Err(Refusal::new(
            EngineCode::AxUnsupported,
            Reason::SnapshotUnsupported
        ))
    );
}
