//! How long the hooks' thread may be away before its hooks count as lost. Windows drops a hook
//! that answers later than `LowLevelHooksTimeout`, which a user can lower.

use std::time::Duration;

/// What the user's desktop settings say about `LowLevelHooksTimeout`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookTimeout {
    /// Not set: Windows waits its default.
    Default,
    Ms(u32),
    /// Set to something this engine cannot read.
    Unreadable,
}

const DEFAULT_MS: u32 = 300;
/// How much sooner than Windows the guard gives up.
const MARGIN_MS: u32 = 50;

/// `None` when the timeout is unknown, or so short that a late beat could not be told from a
/// lost hook.
#[must_use]
pub fn lost_after(timeout: HookTimeout, beat_ms: u32) -> Option<Duration> {
    let timeout_ms = match timeout {
        HookTimeout::Default => DEFAULT_MS,
        HookTimeout::Ms(ms) => ms.min(DEFAULT_MS),
        HookTimeout::Unreadable => return None,
    };
    let limit_ms = timeout_ms.checked_sub(MARGIN_MS)?;
    (limit_ms >= 2 * beat_ms).then(|| Duration::from_millis(limit_ms.into()))
}
