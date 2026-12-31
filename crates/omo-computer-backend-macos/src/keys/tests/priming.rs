//! The priming state table: what each start and each move leaves, and whether the key goes out.

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{Effect, FakeServer, Happens, Move, APP, SIBLING, TAG, TARGET, USER_APP, WANTED};
use crate::keys::seam::Focus;
use crate::keys::KeyRoute;

const UNPROVEN: Refusal = Refusal::new(EngineCode::BackgroundUnavailable, Reason::KeyRouteUnproven);
const USER_ACTIVE: Refusal = Refusal::new(
    EngineCode::BackgroundUnavailable,
    Reason::UserActiveInTarget,
);
const GONE: Refusal = Refusal::bare(EngineCode::WindowNotFound);

const RECORDS: [Move; 2] = [Move::FocusRecord(WANTED), Move::KeyWindow(WANTED)];
const AX: Move = Move::AxFocus(WANTED);

struct Row {
    name: &'static str,
    arrange: fn(&mut FakeServer),
    /// The moves made for the target window.
    moves: Vec<Move>,
    refusal: Option<Refusal>,
}

fn records(times: usize) -> Vec<Move> {
    RECORDS.repeat(times)
}

#[test]
#[allow(clippy::too_many_lines)] // one table
fn the_priming_table() {
    use Effect::{Ignored, Refused};
    let rows = [
        Row {
            name: "the target is already key",
            arrange: |s| s.happens(Happens::AppFocuses(Some(WANTED))),
            moves: vec![],
            refusal: None,
        },
        Row {
            name: "the first records work",
            arrange: |_| {},
            moves: records(1),
            refusal: None,
        },
        Row {
            name: "no window of the application was key",
            arrange: |s| s.happens(Happens::AppFocuses(None)),
            moves: records(1),
            refusal: None,
        },
        Row {
            name: "the window is focused but the element is in another one",
            arrange: |s| {
                let split = Focus {
                    window: Some(WANTED),
                    element_window: Some(SIBLING),
                };
                s.focus.insert(APP, split);
            },
            moves: records(1),
            refusal: None,
        },
        Row {
            name: "the element is in the window but another one is focused",
            arrange: |s| {
                let split = Focus {
                    window: Some(SIBLING),
                    element_window: Some(WANTED),
                };
                s.focus.insert(APP, split);
            },
            moves: records(1),
            refusal: None,
        },
        Row {
            name: "the second records work",
            arrange: |s| s.effects = [Ignored].into(),
            moves: records(2),
            refusal: None,
        },
        Row {
            name: "a refused record is followed by the next move",
            arrange: |s| s.effects = [Refused, Ignored].into(),
            moves: records(3),
            refusal: None,
        },
        Row {
            name: "only the accessibility write works",
            arrange: |s| s.effects = [Ignored; 3].into(),
            moves: [records(3), vec![AX]].concat(),
            refusal: None,
        },
        Row {
            name: "nothing works",
            arrange: |s| s.effects = [Ignored; 4].into(),
            moves: [records(3), vec![AX]].concat(),
            refusal: Some(UNPROVEN),
        },
        Row {
            name: "the application does not answer",
            arrange: |s| s.unreadable.push(APP),
            moves: vec![],
            refusal: Some(UNPROVEN),
        },
        Row {
            name: "the window is gone",
            arrange: |s| s.exists = false,
            moves: vec![],
            refusal: Some(GONE),
        },
        Row {
            name: "the window closes while it is primed",
            arrange: |s| {
                s.effects = [Ignored; 4].into();
                s.after_moves = Some((1, Happens::WindowCloses));
            },
            moves: records(1),
            refusal: Some(GONE),
        },
        Row {
            name: "the user is working in the sibling window",
            arrange: |s| {
                s.front = Some(APP);
                s.user_input_ago(1_499);
            },
            moves: vec![],
            refusal: Some(USER_ACTIVE),
        },
        Row {
            name: "the user left the sibling window alone",
            arrange: |s| {
                s.front = Some(APP);
                s.user_input_ago(1_500);
            },
            moves: records(1),
            refusal: None,
        },
        Row {
            name: "the user is typing in another application",
            arrange: |s| s.user_input_ago(0),
            moves: records(1),
            refusal: None,
        },
        Row {
            name: "the front application is unknown and the user is active",
            arrange: |s| {
                s.front = None;
                s.user_input_ago(0);
            },
            moves: vec![],
            refusal: Some(USER_ACTIVE),
        },
        Row {
            name: "the user types into the target window itself",
            arrange: |s| {
                s.happens(Happens::UserClicks {
                    pid: APP,
                    window: WANTED,
                });
            },
            moves: vec![],
            refusal: None,
        },
        Row {
            name: "the user turns to the sibling window between the two records",
            arrange: |s| {
                s.after_moves = Some((
                    1,
                    Happens::UserClicks {
                        pid: APP,
                        window: SIBLING,
                    },
                ));
            },
            moves: vec![Move::FocusRecord(WANTED)],
            refusal: Some(USER_ACTIVE),
        },
        Row {
            name: "the user starts typing in the application as the target becomes key",
            arrange: |s| {
                s.front = Some(APP);
                s.after_moves = Some((2, Happens::UserTypes));
            },
            moves: records(1),
            refusal: Some(USER_ACTIVE),
        },
    ];
    for Row {
        name,
        arrange,
        moves,
        refusal,
    } in rows
    {
        let mut server = FakeServer::new();
        arrange(&mut server);
        let mut route = KeyRoute::new(&mut server);
        let sent = route.key(TARGET, "a", true, TAG);
        assert_eq!(sent.err(), refusal, "{name}");
        drop(route);
        let for_target: Vec<Move> = server
            .moves
            .iter()
            .copied()
            .filter(|made| RECORDS.contains(made) || *made == AX)
            .collect();
        assert_eq!(for_target, moves, "{name}");
        let landed = if refusal.is_none() {
            vec![Some(WANTED)]
        } else {
            vec![]
        };
        assert_eq!(server.typed_into(), landed, "{name}");
        assert_eq!(
            server.key_window(USER_APP),
            Some(super::kit::USER_WINDOW),
            "{name}"
        );
    }
}

/// The lease the stroke runs beside is over: the session has to come back to give it up.
#[test]
fn a_lease_that_ends_stops_the_priming_at_the_next_look() {
    let mut server = FakeServer::new();
    server.effects = [Effect::Ignored; 4].into();
    server.ended_at = Some(10_060);
    let refused = KeyRoute::new(&mut server).key(TARGET, "a", true, TAG);
    assert_eq!(refused, Err(UNPROVEN));
    assert!(server.received.is_empty());
    assert!(server.elapsed() <= 60 + 120, "{} ms", server.elapsed());
}

#[test]
fn an_unproven_window_gives_up_within_its_budget() {
    let mut server = FakeServer::new();
    server.effects = [Effect::Ignored; 4].into();
    let refused = KeyRoute::new(&mut server).key(TARGET, "a", true, TAG);
    assert_eq!(refused, Err(UNPROVEN));
    // One short and two full settles after a focus record, then the confirmation of each move.
    assert_eq!(server.elapsed(), (10 + 40) + 2 * (120 + 120) + 40);
}
