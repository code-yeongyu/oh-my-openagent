//! Opening an application or its window while the user works in another one.
//!
//! macOS has no call that opens a window of a running application in the background: asking it to
//! open one that has no window brings it forward, whatever the caller asks for. So an application
//! that is not running is launched without activation, and a running one opens a window through its
//! own menu (`menu`). The front application is watched all the while (`watch`): an application that
//! comes forward anyway is a failure, reported as one.

mod find;
pub mod menu;
mod open;
#[cfg(target_os = "macos")]
pub mod os;
pub mod seam;
#[cfg(test)]
pub(crate) mod tests;
mod watch;

use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};

pub use find::{find, Found};
pub use open::{answers_applications, open};
use seam::Bundle;

/// How long a started application may take to show a window.
pub const LAUNCH_DEADLINE_MS: u64 = 10_000;
/// How long a running application may take to show a window after its menu item was pressed.
pub const REOPEN_DEADLINE_MS: u64 = 5_000;
/// How long a menu bar may take to read.
pub const MENU_DEADLINE_MS: u64 = 3_000;
/// How long all applications together may take to say whether this login session names windows. The
/// host waits longer for the whole diagnosis, and would end an engine that is still busy with it.
pub const ANSWERS_DEADLINE_MS: u64 = 1_000;
/// How long the front application is still watched once the window is there: an application may
/// come forward after it has shown its window.
pub const SETTLE_MS: u64 = 500;
/// How long the user's application may take to be in front again.
pub const GIVE_BACK_DEADLINE_MS: u64 = 1_000;

/// One call.
pub struct Request<'a> {
    /// A bundle id, or the absolute path of an application.
    pub target: &'a str,
    /// The session's consent and target rules for this application, asked before anything starts.
    pub admit: &'a mut dyn FnMut(&Bundle) -> BackendResult<()>,
    /// Whether the call was stopped. Asked between reads.
    pub interrupted: &'a mut dyn FnMut() -> bool,
}

/// The application has a window, and it did not come forward.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Opened {
    /// This window was not open before. The window list and accessibility both name it.
    Appeared { pid: u32, window: u32 },
    /// The application already had these windows, front to back; nothing was sent to it.
    AlreadyOpen { pid: u32, windows: Vec<u32> },
}

/// What became of the front an application took.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Front {
    /// The user's application is in front again.
    GivenBack,
    /// The user chose another application meanwhile; it was left alone.
    UserMovedOn,
    /// The user's application did not come back.
    Kept,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    /// Nothing was started or pressed.
    Refused(Refusal),
    /// The application came to the front. `window` is the window it had opened by then.
    CameForward {
        pid: u32,
        window: Option<u32>,
        front: Front,
    },
    /// It was asked, and no new window of it was proven in time.
    NoWindow,
    /// The call was stopped after the application was asked.
    Interrupted,
}

impl From<Refusal> for Failure {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl Failure {
    /// The error-table row this failure answers with. Every failure after the application was asked
    /// has a row that says something was sent and that must not be retried blindly.
    #[must_use]
    pub fn refusal(&self) -> Refusal {
        Refusal::bare(match self {
            Self::Refused(refusal) => return refusal.clone(),
            Self::CameForward {
                front: Front::Kept, ..
            } => EngineCode::FocusRestoreFailed,
            Self::CameForward { .. } => EngineCode::InputFailed,
            Self::NoWindow | Self::Interrupted => EngineCode::AxUnconfirmed,
        })
    }
}

const UNREADABLE: Refusal = Refusal::new(EngineCode::Internal, Reason::WindowsUnsupported);
