//! The return, component by component.

use omo_computer_core::backend::foreground::Foreground;

use super::kit::{FakeDesk, User};
use super::stage::{
    visiting, D1, DESKTOP, FULL_SCREEN, HOME, HOME_PID, OTHER, SIBLING, TARGET, THIRD,
};

#[test]
fn each_component_goes_back_alone_and_only_from_where_the_lease_left_it() {
    struct Row {
        case: &'static str,
        /// What the user did before the lease ended: the session asks for none of it back.
        earlier: &'static [User],
        /// What the user does between the session's read and the return.
        since: &'static [User],
        focus: bool,
        space: bool,
        pointer: bool,
        /// Front window, shown Space and pointer afterwards.
        after: (u32, u64, f64),
        activations: &'static [(u32, Option<u32>)],
    }
    const ALL: Row = Row {
        case: "everything goes back",
        earlier: &[],
        since: &[],
        focus: true,
        space: true,
        pointer: true,
        after: (HOME, FULL_SCREEN, 5.0),
        activations: &[(HOME_PID, Some(HOME))],
    };
    let rows = [
        ALL,
        Row {
            case: "nothing is asked back",
            focus: false,
            space: false,
            pointer: false,
            after: (TARGET, DESKTOP, 60.0),
            activations: &[],
            ..ALL
        },
        Row {
            case: "only the pointer",
            focus: false,
            space: false,
            after: (TARGET, DESKTOP, 5.0),
            activations: &[],
            ..ALL
        },
        Row {
            case: "the pointer is the user's",
            pointer: false,
            after: (HOME, FULL_SCREEN, 60.0),
            ..ALL
        },
        Row {
            case: "the user works in another application of the visited Space",
            earlier: &[User::Clicks(OTHER)],
            focus: false,
            after: (OTHER, DESKTOP, 5.0),
            activations: &[],
            ..ALL
        },
        Row {
            case: "the user swiped to a third Space",
            earlier: &[User::Swipes(D1, THIRD)],
            space: false,
            after: (0, THIRD, 5.0),
            activations: &[],
            ..ALL
        },
        Row {
            case: "the user switches application as the lease ends",
            since: &[User::Clicks(OTHER)],
            after: (OTHER, DESKTOP, 5.0),
            activations: &[],
            ..ALL
        },
        Row {
            case: "the user picks the application's other window as the lease ends",
            since: &[User::Clicks(SIBLING)],
            after: (SIBLING, DESKTOP, 5.0),
            activations: &[],
            ..ALL
        },
        Row {
            case: "the user swipes as the lease ends",
            since: &[User::Swipes(D1, THIRD)],
            after: (0, THIRD, 5.0),
            activations: &[],
            ..ALL
        },
        Row {
            case: "the user moves the pointer as the lease ends",
            since: &[User::MovesPointer(77.0)],
            after: (HOME, FULL_SCREEN, 77.0),
            ..ALL
        },
    ];
    for row in rows {
        let (mut lease, origin) = visiting(FakeDesk::new());
        for user in row.earlier {
            lease.desk.act(user.clone());
        }
        let observed = lease.origin().expect("observed");
        let mut desired = observed.clone();
        if row.focus {
            desired.front_window = origin.front_window;
            desired.key_pid = origin.key_pid;
        }
        if row.space {
            desired.spaces = origin.spaces;
        }
        if row.pointer {
            desired.pointer = origin.pointer;
        }
        for user in row.since {
            lease.desk.act(user.clone());
        }
        let after = lease.restore(&observed, &desired).expect(row.case);
        let front = after.front_window.map_or(0, |id| id.parse().expect("id"));
        let space: u64 = after.spaces[D1].parse().expect("space");
        let pointer = after.pointer.expect("pointer").x;
        assert_eq!((front, space, pointer), row.after, "{}", row.case);
        assert_eq!(lease.desk.activations, row.activations, "{}", row.case);
        let owed = row.pointer
            && row
                .since
                .iter()
                .all(|u| !matches!(u, User::MovesPointer(_)));
        assert_eq!(lease.desk.pointer_writes, u32::from(owed), "{}", row.case);
    }
}
