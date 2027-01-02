//! From a window number to its `AXWindow` element. `AXWindows` answers first. It omits windows on
//! other Spaces, so a window it does not hold is looked for by token: an app numbers the elements
//! it hands out, and a token naming one of those ids reaches the element wherever its window is.
//! Nothing says which id a window has, so the scan tries them in order, bounded twice.

use omo_computer_core::ax::{Slice, SLICE_MS};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};

use super::seam::{AxServer, Element, Listed, RemoteToken};

/// Element ids one scan tries at most.
pub const TOKEN_IDS: u64 = 0x8000;

/// The time one scan may take. An app that has handed out many elements answers most ids, so
/// the id cap alone does not bound the wait.
pub const SCAN_BUDGET_MS: u64 = 500;

/// 'coco': the token names a Cocoa accessibility element.
const COCOA: u32 = 0x636f_636f;

/// A login session can reach a state in which accessibility answers the application itself for each
/// of its windows. No window can be read or proven then, and the user has to log in again.
pub const ANSWERS_APPLICATION: Refusal =
    Refusal::new(EngineCode::AxFailed, Reason::AxAnswersApplication);

const NO_ROUTE: Refusal = Refusal::new(EngineCode::AxUnsupported, Reason::SnapshotUnsupported);

/// The `AXWindow` element of window `number` of `pid`.
///
/// # Errors
/// `AxUnsupported` when the app offers no window list, or omits the window and the token symbols
/// did not resolve; `AxFailed` when the app did not answer, or answered itself in place of its
/// windows; `WindowNotFound` when the scan ends at a bound without the window.
pub fn resolve<S: AxServer>(server: &mut S, pid: u32, number: u32) -> BackendResult<Element> {
    match server.window(pid, number, SLICE_MS) {
        Listed::Found(element) => Ok(element),
        Listed::Absent => scan(server, pid, number),
        Listed::Application => Err(ANSWERS_APPLICATION),
        Listed::Unsupported => Err(NO_ROUTE),
        Listed::Hung => Err(Refusal::bare(EngineCode::AxFailed)),
    }
}

fn scan<S: AxServer>(server: &mut S, pid: u32, number: u32) -> BackendResult<Element> {
    let until = server.now_ms().saturating_add(SCAN_BUDGET_MS);
    for id in 0..TOKEN_IDS {
        let left = until.saturating_sub(server.now_ms());
        if left == 0 || server.is_interrupted() {
            break;
        }
        let tokens = server.remote_token().ok_or(NO_ROUTE)?;
        let token = token(pid, id);
        if is_window(tokens, &token, number, left.min(SLICE_MS)) {
            if let Some(element) = tokens.resolve(&token) {
                return Ok(element);
            }
        }
    }
    // A scan the end of a lease cut short does not say the window is gone.
    let code = if server.is_interrupted() {
        EngineCode::AxFailed
    } else {
        EngineCode::WindowNotFound
    };
    Err(Refusal::bare(code))
}

/// Every element inside a window reports that window's number, so the role decides.
fn is_window(tokens: &mut dyn RemoteToken, token: &[u8], number: u32, slice_ms: u64) -> bool {
    tokens.window_number(token, slice_ms) == Slice::Read(Some(number))
        && tokens.role(token, slice_ms) == Slice::Read(Some("AXWindow".to_owned()))
}

/// The token of element `id` of `pid`: the pid, zero, the element kind, the id.
fn token(pid: u32, id: u64) -> [u8; 20] {
    let mut token = [0; 20];
    token[..4].copy_from_slice(&pid.to_ne_bytes());
    token[8..12].copy_from_slice(&COCOA.to_ne_bytes());
    token[12..].copy_from_slice(&id.to_ne_bytes());
    token
}
