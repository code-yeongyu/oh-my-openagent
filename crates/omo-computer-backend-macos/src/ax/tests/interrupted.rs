//! A long read under a lease the user ends: the read stops, so the session can give the lease back.

use omo_computer_core::ax::{AxReader, Slice, SLICE_MS};
use omo_computer_core::backend::SettleSource;
use omo_computer_core::error::EngineCode;

use super::kit::{node, FakeAx, FakeToken};
use crate::ax::seam::Listed;
use crate::ax::MacAx;

const ENDED_AT: u64 = 1_000;
const OVER_BY: u64 = ENDED_AT + 500;

/// A slow application: every node costs almost a whole slice.
fn slow() -> FakeAx {
    let mut fake = FakeAx {
        read_cost_ms: SLICE_MS - 10,
        ended_at: Some(ENDED_AT),
        ..FakeAx::default()
    };
    fake.tree(100, 60, 60);
    fake.window(7, 70, 1_000, 100);
    fake
}

#[test]
fn the_loading_check_stops_when_the_lease_ends() {
    let mut ax = MacAx::new(slow());
    ax.busy("7").expect("what was read");
    let now = ax.server().now;
    assert!((ENDED_AT..=OVER_BY).contains(&now), "stopped at {now}");
}

#[test]
fn a_walk_stops_when_the_lease_ends_and_starts_no_further_read() {
    let mut ax = MacAx::new(slow());
    let root = ax.root("7").expect("root").node.handle.expect("a handle");
    let Slice::Read(first) = ax.children(root, 0, 60_000) else {
        panic!("the children read before the end count");
    };
    assert!(!first.is_empty());
    let now = ax.server().now;
    assert!((ENDED_AT..=OVER_BY).contains(&now), "stopped at {now}");
    assert!(matches!(ax.children(root, 1, 60_000), Slice::Hung));
    assert_eq!(ax.server().now, now, "nothing was asked");
}

#[test]
fn a_scan_the_end_of_a_lease_cut_short_does_not_call_the_window_gone() {
    let mut fake = slow();
    fake.now = ENDED_AT - 100;
    fake.listed = Some(Listed::Absent);
    fake.token = Some(FakeToken {
        cost_ms: 10,
        ..FakeToken::default()
    });
    let mut ax = MacAx::new(fake);
    let refused = ax.root("7").expect_err("no element");
    assert_eq!(refused.code, EngineCode::AxFailed);
    assert_eq!(ax.server().now, ENDED_AT);
}

#[test]
fn waking_an_electron_window_stops_when_the_lease_ends() {
    let mut fake = FakeAx {
        ended_at: Some(150),
        electron: vec![70],
        ..FakeAx::default()
    };
    fake.window(7, 70, 1_000, 100);
    fake.add(100, node("AXWindow"), Vec::new());
    let mut ax = MacAx::new(fake);
    ax.root("7").expect("the empty tree");
    let now = ax.server().now;
    assert!((150..=250).contains(&now), "stopped at {now}");
    assert!(
        ax.server().writes.is_empty(),
        "nothing more was asked of it"
    );
}
