//! What is decided before an application is asked for a window, and the asking.

use std::collections::BTreeSet;

use omo_computer_core::ax::Slice;
use omo_computer_core::backend::launcher::LAUNCH_NEEDS_USER;
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};

use super::seam::{AppWindows, Bundle, Desk};
use super::watch::{open_windows, Watch};
use super::{
    menu, Failure, Opened, Request, LAUNCH_DEADLINE_MS, MENU_DEADLINE_MS, REOPEN_DEADLINE_MS,
    UNREADABLE,
};
use crate::ax::seam::{AxStatus, Element};
use crate::ax::windows::ANSWERS_APPLICATION;

const AMBIGUOUS: Refusal = Refusal::new(EngineCode::InvalidTarget, Reason::Ambiguous);
const NO_ANSWER: Refusal = Refusal::bare(EngineCode::AxFailed);

/// Gives the application a window without bringing it forward.
///
/// # Errors
/// [`Failure::Refused`] when nothing was started or pressed; the other failures say what happened
/// to an application that was asked.
pub fn open<D: Desk + ?Sized>(desk: &mut D, request: Request<'_>) -> Result<Opened, Failure> {
    let bundle = resolve(desk, request.target)?;
    (request.admit)(&bundle)?;
    if !desk.accessibility_granted() {
        return Err(Refusal::bare(EngineCode::PermissionDenied).into());
    }
    let user = desk.front_pid().ok_or(UNREADABLE)?;
    trustworthy(&desk.app_windows(user))?;
    let step = match desk.processes(&bundle).as_slice() {
        [] => Step::Launch,
        [pid] => match reopen(desk, *pid)? {
            Reopen::Open(windows) => return Ok(Opened::AlreadyOpen { pid: *pid, windows }),
            Reopen::Press(item) => Step::Press(item),
        },
        _ => return Err(AMBIGUOUS.into()),
    };
    if (request.interrupted)() {
        return Err(Refusal::bare(EngineCode::Cancelled).into());
    }
    // Read last: the reads above took their time, and the user may have moved meanwhile.
    let before = desk.windows().ok_or(UNREADABLE)?;
    let origin = desk.front_pid().ok_or(UNREADABLE)?;
    let was_front = desk.processes(&bundle).contains(&origin);
    let wait_ms = ask(desk, &bundle, step)?;
    let until_ms = desk.now_ms().saturating_add(wait_ms);
    Watch {
        bundle: &bundle,
        old: before
            .iter()
            .filter(|w| w.on_screen)
            .map(|w| w.number)
            .collect(),
        origin,
        was_front,
        until_ms,
    }
    .run(desk, request.interrupted)
}

fn resolve<D: Desk + ?Sized>(desk: &mut D, target: &str) -> BackendResult<Bundle> {
    let mut found = if target.starts_with('/') {
        desk.bundle_at(target).into_iter().collect()
    } else {
        desk.installed(target)
    };
    let bundle = found
        .pop()
        .ok_or(Refusal::new(EngineCode::InvalidTarget, Reason::AppUnknown))?;
    if found.is_empty() {
        Ok(bundle)
    } else {
        Err(AMBIGUOUS)
    }
}

enum Step {
    Launch,
    Press(Element),
}

enum Reopen {
    Open(Vec<u32>),
    Press(Element),
}

/// How a running application gets a window.
fn reopen<D: Desk + ?Sized>(desk: &mut D, pid: u32) -> BackendResult<Reopen> {
    let listed = desk.app_windows(pid);
    trustworthy(&listed)?;
    if listed == AppWindows::Hung {
        return Err(NO_ANSWER);
    }
    let windows = open_windows(desk, &[pid]).ok_or(UNREADABLE)?;
    if !windows.is_empty() {
        return Ok(Reopen::Open(
            windows.into_iter().map(|w| w.number).collect(),
        ));
    }
    let until_ms = desk.now_ms().saturating_add(MENU_DEADLINE_MS);
    let Slice::Read(items) = desk.menu(pid, until_ms) else {
        return Err(NO_ANSWER);
    };
    menu::opener(&items)
        .map(Reopen::Press)
        .ok_or(LAUNCH_NEEDS_USER)
}

/// How many applications in sight are asked at most: each may take as long as one slice to answer.
const ASKED: usize = 5;

/// Whether accessibility answers applications in place of windows in this login session. The first
/// application in sight that lists anything decides.
pub fn answers_applications(desk: &mut dyn Desk) -> bool {
    let mut asked = BTreeSet::new();
    let windows = desk.windows().unwrap_or_default();
    let in_sight = windows.iter().filter(|w| w.on_screen).map(|w| w.pid);
    for pid in in_sight.filter(|pid| asked.insert(*pid)).take(ASKED) {
        let listed = desk.app_windows(pid);
        if trustworthy(&listed).is_err() {
            return true;
        }
        if matches!(&listed, AppWindows::Listed(list) if !list.is_empty()) {
            return false;
        }
    }
    false
}

/// Where no window can be proven, nothing may be started either: see [`ANSWERS_APPLICATION`].
fn trustworthy(windows: &AppWindows) -> BackendResult<()> {
    match windows {
        AppWindows::Listed(list) if list.iter().any(|w| w.role == "AXApplication") => {
            Err(ANSWERS_APPLICATION)
        }
        AppWindows::Listed(_) | AppWindows::Unsupported | AppWindows::Hung => Ok(()),
    }
}

/// Asks once, and says how long the window may take.
fn ask<D: Desk + ?Sized>(desk: &mut D, bundle: &Bundle, step: Step) -> BackendResult<u64> {
    match step {
        Step::Launch if desk.launch(bundle) => Ok(LAUNCH_DEADLINE_MS),
        Step::Launch => Err(LAUNCH_NEEDS_USER),
        Step::Press(item) => match desk.press(item) {
            // An application that opens a window inside the press may answer too late: the window
            // decides.
            AxStatus::Done | AxStatus::Unanswered | AxStatus::Failed => Ok(REOPEN_DEADLINE_MS),
            AxStatus::Unsupported | AxStatus::Gone => Err(LAUNCH_NEEDS_USER),
        },
    }
}
