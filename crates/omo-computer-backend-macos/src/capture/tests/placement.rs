//! Space placement (plan item M1), read through `windows()`.

use omo_computer_core::backend::WindowFilter;
use omo_computer_core::listing::Placement::{self, Current, Other, Unknown};

use super::kit::{window, FakeOs, OWN_PID};
use crate::capture::placement::ManagedDisplay;
use crate::capture::Capturer;

fn display(current: u64, spaces: &[u64]) -> ManagedDisplay {
    ManagedDisplay {
        current: Some(current),
        spaces: spaces.to_vec(),
    }
}

/// Windows 1, 2, ... on the given Spaces; `None` is a membership read that failed.
fn desktop(windows: &[Option<&[u64]>], managed: Option<Vec<ManagedDisplay>>) -> FakeOs {
    let numbered = || (1u32..).zip(windows);
    let mut os = FakeOs::with_windows(numbered().map(|(n, _)| window(n, 100 + n)).collect());
    os.spaces = numbered()
        .filter_map(|(n, ids)| ids.map(|ids| (n, ids.to_vec())))
        .collect();
    os.managed = managed;
    os
}

fn placed(os: FakeOs) -> Vec<(Placement, Option<String>)> {
    let list = Capturer::new(os, OWN_PID)
        .windows(&WindowFilter::default())
        .expect("listing");
    list.windows
        .into_iter()
        .map(|w| (w.placement, w.space))
        .collect()
}

#[test]
fn one_display_decision_table() {
    type Row = (
        &'static str,
        Option<&'static [u64]>,
        Placement,
        Option<&'static str>,
    );
    let rows: [Row; 9] = [
        ("on the current Space", Some(&[1]), Current, Some("1")),
        ("on another Space", Some(&[2]), Other, Some("2")),
        ("on every Space", Some(&[3, 1, 2]), Current, None),
        (
            "on every desktop, behind a full-screen Space",
            Some(&[2, 3]),
            Other,
            None,
        ),
        ("membership unread", None, Unknown, None),
        ("on no Space", Some(&[]), Unknown, None),
        ("on an unmanaged Space", Some(&[9]), Unknown, Some("9")),
        (
            "on the current and an unmanaged Space",
            Some(&[1, 9]),
            Unknown,
            None,
        ),
        (
            "on an unmanaged and the current Space",
            Some(&[9, 1]),
            Unknown,
            None,
        ),
    ];
    for (case, ids, placement, space) in rows {
        let os = desktop(&[ids], Some(vec![display(1, &[1, 2, 3])]));
        assert_eq!(
            placed(os),
            vec![(placement, space.map(String::from))],
            "{case}"
        );
    }
}

#[test]
fn a_missing_symbol_places_nothing() {
    let space = || Some("1".to_owned());
    let no_symbols = desktop(&[None], None);
    assert_eq!(placed(no_symbols), vec![(Unknown, None)]);
    let no_displays = desktop(&[Some(&[1])], None);
    assert_eq!(placed(no_displays), vec![(Unknown, space())]);
}

#[test]
fn each_display_has_its_own_current_space() {
    // Both displays show a window at once. One global active Space (7, on the display with the
    // focus) would call window 1 `Other`. The records arrive in the window server's order.
    let windows: [Option<&[u64]>; 4] = [Some(&[1]), Some(&[7]), Some(&[2]), Some(&[8])];
    let managed = vec![display(7, &[7, 8]), display(1, &[1, 2])];
    let placements = |os| placed(os).into_iter().map(|(p, _)| p).collect::<Vec<_>>();
    assert_eq!(
        placements(desktop(&windows, Some(managed))),
        vec![Current, Current, Other, Other]
    );

    // The second display moves to Space 8. The first display's windows keep their placement.
    let managed = vec![display(8, &[7, 8]), display(1, &[1, 2])];
    assert_eq!(
        placements(desktop(&windows, Some(managed))),
        vec![Current, Other, Other, Current]
    );
}

#[test]
fn a_display_record_that_contradicts_itself_places_nothing() {
    let unread = ManagedDisplay {
        current: None,
        spaces: vec![7, 8],
    };
    for (case, second) in [
        ("current unread", unread),
        ("current not among its Spaces", display(5, &[7, 8])),
    ] {
        let os = desktop(
            &[Some(&[7]), Some(&[1])],
            Some(vec![display(1, &[1, 2]), second]),
        );
        let expected = vec![
            (Unknown, Some("7".to_owned())),
            (Current, Some("1".to_owned())),
        ];
        assert_eq!(placed(os), expected, "{case}");
    }
}

#[test]
fn a_space_two_displays_claim_places_nothing() {
    let managed = vec![display(1, &[1, 2]), display(2, &[2, 3])];
    let os = desktop(&[Some(&[2]), Some(&[1])], Some(managed));
    let expected = vec![
        (Unknown, Some("2".to_owned())),
        (Current, Some("1".to_owned())),
    ];
    assert_eq!(placed(os), expected);
}

#[test]
fn a_space_change_during_the_read_places_nothing() {
    // The window follows the person from Space 1 to 2. It is never on another Space, but its new
    // membership against the old current Space reads as `Other`.
    let mut os = desktop(&[Some(&[2])], Some(vec![display(1, &[1, 2])]));
    os.switch = Some(vec![display(2, &[1, 2])]);
    assert_eq!(placed(os), vec![(Unknown, Some("2".to_owned()))]);
}

#[test]
fn an_empty_membership_read_while_the_displays_change_hides_no_window() {
    let mut os = desktop(&[Some(&[])], Some(vec![display(1, &[1, 2])]));
    os.windows[0].on_screen = false;
    os.switch = Some(vec![display(3, &[3])]);
    assert_eq!(placed(os), vec![(Unknown, None)]);
}
