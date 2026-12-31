//! `scroll` and `drag`: pointer strokes of more than a click, built once and sent through the same
//! funnel. Both begin with a move, so what is under the point gets the wheel or the press.

use omo_computer_core::backend::{InputEvent, Refusal};
use omo_computer_core::error::EngineCode;
use omo_computer_core::methods::Method;
use omo_computer_core::params::{Button, DragParams, Point, ScrollDirection, ScrollParams};
use omo_computer_core::requests::{read_drag, read_scroll, At, Verb};
use omo_computer_core::results::ExecReply;
use omo_computer_safety::{Call, TargetRef, VerbKind};

use crate::frames::admit::frame_key;
use crate::mutate::{key_event, route_for, Mutation, Refused};
use crate::{Session, NOT_OPEN};

/// A scroll that names no distance.
const NO_DISTANCE: Refusal = Refusal::bare(EngineCode::InvalidTarget);

/// The pixels one wheel notch stands for on every system.
const NOTCH_PX: f64 = 40.0;

fn aimed_at(target: Option<&str>, points: Vec<Point>) -> Call<'_> {
    Call {
        verb: VerbKind::Pointer,
        target: TargetRef::read(target),
        points,
        chord: None,
        force: false,
    }
}

/// The wheel event of a scroll in pixels, positive right and down, with its notches added.
fn wheel(
    (dx, dy): (Option<f64>, Option<f64>),
    clicks: Option<u32>,
    direction: Option<ScrollDirection>,
) -> Option<InputEvent> {
    let notches = NOTCH_PX * f64::from(clicks.unwrap_or(1));
    let (right, down) = match direction {
        None => (0.0, 0.0),
        Some(ScrollDirection::Up) => (0.0, -notches),
        Some(ScrollDirection::Down) => (0.0, notches),
        Some(ScrollDirection::Left) => (-notches, 0.0),
        Some(ScrollDirection::Right) => (notches, 0.0),
    };
    let (dx, dy) = (dx.unwrap_or(0.0) + right, dy.unwrap_or(0.0) + down);
    (dx != 0.0 || dy != 0.0).then_some(InputEvent::Scroll { dx, dy })
}

impl Session {
    /// Turns the wheel over a point of the target's latest frame.
    ///
    /// # Errors
    /// [`NOT_OPEN`], `InvalidTarget` for no distance, or the funnel's refusal.
    pub fn scroll(&mut self, params: ScrollParams) -> Result<ExecReply, Refused> {
        let dispatched = serde_json::to_value(&params).unwrap_or_default();
        let request = read_scroll(params);
        let Verb::Scroll {
            at,
            dx,
            dy,
            clicks,
            direction,
        } = request.verb
        else {
            unreachable!("read_scroll always reads a scroll");
        };
        self.opened.as_ref().ok_or(NOT_OPEN)?;
        let target = request.target.as_deref();
        let Some(turn) = wheel((dx, dy), clicks, direction) else {
            return Err(self.refused_unsent(target, NO_DISTANCE.into()));
        };
        let (key, point, check) = self.frame_for(target, None, at, false);
        let mut mutation = Mutation::exec(
            Method::Scroll,
            aimed_at(target, vec![point]),
            vec![InputEvent::PointerMove(point), turn],
            route_for(target, request.policy.delivery),
            &request.authority,
        )
        .with_frame_check(check.0, check.1);
        mutation.delivery = request.policy.delivery;
        self.traced(dispatched, &key, mutation)
    }

    /// Presses at `from`, moves through `path` to `to` and releases there, as one call.
    ///
    /// # Errors
    /// [`NOT_OPEN`] or the funnel's refusal; every point is checked before anything is sent.
    pub fn drag(&mut self, params: DragParams) -> Result<ExecReply, Refused> {
        let dispatched = serde_json::to_value(&params).unwrap_or_default();
        let request = read_drag(params);
        let Verb::Drag {
            from,
            to,
            button,
            modifiers,
            path,
        } = request.verb
        else {
            unreachable!("read_drag always reads a drag");
        };
        let target = request.target.as_deref();
        let key = frame_key(target);
        let stops: Vec<At> = std::iter::once(from).chain(path).chain([to]).collect();
        let mapped = self
            .admit_frame(&key, request.frame_id.as_deref())
            .and_then(|frame| stops.iter().map(|at| frame.map(*at)).collect());
        let (points, refusal) = match mapped {
            Ok(points) => (points, None),
            Err(refusal) => {
                let raw = stops.iter().map(|at| Point { x: at.x, y: at.y });
                (raw.collect::<Vec<_>>(), Some(refusal))
            }
        };
        let button = button.unwrap_or(Button::Left);
        let mut moves = points.iter().copied().map(InputEvent::PointerMove);
        let mut events: Vec<InputEvent> = moves.next().into_iter().collect();
        events.extend(modifiers.iter().map(|key| key_event(key, true)));
        events.push(InputEvent::Button { button, down: true });
        events.extend(moves);
        events.push(InputEvent::Button {
            button,
            down: false,
        });
        events.extend(modifiers.iter().rev().map(|key| key_event(key, false)));
        let mutation = Mutation::exec(
            Method::Drag,
            aimed_at(target, points),
            events,
            route_for(target, None),
            &request.authority,
        )
        .with_frame(request.frame_id.clone())
        .with_frame_check(refusal, None)
        .with_keys(modifiers);
        self.traced(dispatched, &key, mutation)
    }
}
