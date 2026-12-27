//! Opening an app, or a window of a running one, while the user keeps the foreground.

use super::{BackendResult, Refusal};
use crate::error::{EngineCode, Reason};
use crate::listing::AppInfo;

/// Only the user can open the app: the backend has no way that leaves the foreground alone.
pub const LAUNCH_NEEDS_USER: Refusal = Refusal::new(EngineCode::Internal, Reason::LaunchNeedsUser);

/// Neither method activates anything, sends input or goes through the system's own search.
pub trait AppLauncher {
    /// The apps whose app key or display name is `name`, ignoring ASCII case, running or not.
    /// Starts nothing.
    ///
    /// # Errors
    /// The installed apps cannot be read.
    fn find(&mut self, name: &str) -> BackendResult<Vec<AppInfo>>;

    /// Opens `app`, or a window of it when it runs without one, and answers once `windows()`
    /// lists that window.
    ///
    /// # Errors
    /// [`LAUNCH_NEEDS_USER`] when only an activating way exists; nothing was opened then.
    fn open(&mut self, app: &AppInfo) -> BackendResult<()>;
}
