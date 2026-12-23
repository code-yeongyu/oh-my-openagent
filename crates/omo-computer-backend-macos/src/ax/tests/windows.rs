//! Window resolution: `AXWindows` first, then the bounded token scan for a window it omits
//! because the window is on another Space.

use omo_computer_core::ax::{AxReader, Slice, SLICE_MS};
use omo_computer_core::backend::{Delivered, Refusal, Semantic};
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{node, FakeAx, FakeToken};
use crate::ax::seam::{Element, Listed};
use crate::ax::windows::{ANSWERS_APPLICATION, SCAN_BUDGET_MS, TOKEN_IDS};
use crate::ax::MacAx;

const PID: u32 = 0x0102_0304;
const NOT_FOUND: Refusal = Refusal::bare(EngineCode::WindowNotFound);
const NO_ROUTE: Refusal = Refusal::new(EngineCode::AxUnsupported, Reason::SnapshotUnsupported);

/// The token macOS makes for element `id` of [`PID`]: pid, zero, 'coco', the 64-bit id.
fn token(id: u64) -> Vec<u8> {
    let mut bytes = vec![4, 3, 2, 1, 0, 0, 0, 0, 0x6f, 0x63, 0x6f, 0x63];
    bytes.extend(id.to_le_bytes());
    bytes
}

/// Window 7 (element 100, one button 101) that `AXWindows` omits; the app answers for
/// `elements` as `(token id, window number, element)`.
fn off_space(elements: &[(u64, u32, Element)]) -> FakeAx {
    let mut fake = FakeAx::default();
    fake.window(7, PID, 1_000, 100);
    fake.add(100, node("AXWindow"), vec![101]);
    fake.add(101, node("AXButton"), Vec::new());
    fake.listed = Some(Listed::Absent);
    fake.token = Some(FakeToken {
        elements: elements
            .iter()
            .map(|&(id, window, element)| (token(id), (window, element)))
            .collect(),
        ..FakeToken::default()
    });
    fake
}

fn scanned(ax: &MacAx<FakeAx>) -> usize {
    ax.server().token.as_ref().map_or(0, |t| t.slices.len())
}

#[test]
fn a_window_ax_windows_omits_is_found_by_token_and_pressed() {
    // The button reports the number of the window it sits in, and window 8 has the right role.
    let mut fake = off_space(&[(3, 7, 101), (5, 8, 200), (9, 7, 100)]);
    fake.add(200, node("AXWindow"), Vec::new());
    let mut ax = MacAx::new(fake);
    let root = ax.root("7").expect("root");
    assert_eq!(root.node.role, "AXWindow");
    assert_eq!(scanned(&ax), 10, "the scan stops at the window");

    let handle = root.node.handle.expect("handle");
    let Slice::Read(children) = ax.children(handle, 0, SLICE_MS) else {
        panic!("children");
    };
    let button = children[0].handle.expect("handle");
    assert_eq!(
        ax.perform(button, &Semantic("press".into())),
        Ok(Delivered { count: 1, of: 1 })
    );
    assert_eq!(ax.server().performed, vec![(101, "AXPress".to_owned())]);
}

#[test]
fn the_list_decides_whether_the_token_scan_runs() {
    let failed = Refusal::bare(EngineCode::AxFailed);
    for (listed, tokens, expected, scans) in [
        (Listed::Found(100), true, Ok(()), 0),
        (Listed::Absent, true, Ok(()), 1),
        (Listed::Absent, false, Err(NO_ROUTE), 0),
        (Listed::Application, true, Err(ANSWERS_APPLICATION), 0),
        (Listed::Unsupported, true, Err(NO_ROUTE), 0),
        (Listed::Hung, true, Err(failed), 0),
    ] {
        let mut fake = off_space(&[(0, 7, 100)]);
        fake.listed = Some(listed);
        fake.token = fake.token.filter(|_| tokens);
        let mut ax = MacAx::new(fake);
        let case = format!("{listed:?}, token route {tokens}");
        assert_eq!(ax.root("7").map(|_| ()), expected, "{case}");
        assert_eq!(scanned(&ax), scans, "{case}");
    }
}

#[test]
fn the_scan_ends_at_the_id_cap() {
    for (id, expected) in [(TOKEN_IDS - 1, Ok(())), (TOKEN_IDS, Err(NOT_FOUND))] {
        let mut ax = MacAx::new(off_space(&[(id, 7, 100)]));
        assert_eq!(ax.root("7").map(|_| ()), expected, "window at id {id}");
        assert_eq!(scanned(&ax) as u64, TOKEN_IDS);
    }
}

#[test]
fn the_scan_ends_at_its_time_budget() {
    // Seven probes of 80 ms do not fit in 500 ms: the last one is offered only what is left.
    let mut fake = off_space(&[(7, 7, 100)]);
    fake.token.as_mut().expect("token route").cost_ms = 80;
    let mut ax = MacAx::new(fake);
    assert_eq!(ax.root("7").map(|_| ()), Err(NOT_FOUND));
    assert_eq!(ax.server().now, SCAN_BUDGET_MS);
    let route = ax.server().token.as_ref().expect("token route");
    assert_eq!(route.slices, [250, 250, 250, 250, 180, 100, 20]);
}
