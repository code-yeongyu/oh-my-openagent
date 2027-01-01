//! `engine.hello`: the identity and limits of this engine process. It needs no session, so a
//! host can check the ABI and size its requests before it opens one.

use omo_computer_core::hello::{machine_id, Hello, Limits};
use omo_computer_core::paths::{self, RootsUnavailable};
use omo_computer_session::lock::LOCK_FILE;

/// The generation a stdio engine acts under: one process serves one connection and is never
/// restarted behind it, so its sessions and audit lines all carry the first generation.
const GENERATION: u64 = 1;

/// # Errors
/// The user has no home directory to keep the engine's state in.
pub fn current() -> Result<Hello, RootsUnavailable> {
    let lock = match paths::resolve(|name| std::env::var(name).ok()) {
        Ok(roots) => roots.runtime.join(LOCK_FILE),
        // An engine that can take no lock shares none with another.
        Err(RootsUnavailable::NoRuntimeDir { state }) => state,
        Err(error) => return Err(error),
    };
    Ok(Hello::new(
        env!("CARGO_PKG_VERSION"),
        option_env!("OMO_COMPUTER_BUILD_SHA").unwrap_or("unknown"),
        GENERATION,
        Limits::local(),
        machine_id(lock.as_os_str().as_encoded_bytes(), uid()),
    ))
}

#[cfg(unix)]
fn uid() -> u32 {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

/// Windows has no numeric uid; the lock path is under the user's own `%LOCALAPPDATA%`.
#[cfg(not(unix))]
const fn uid() -> u32 {
    0
}
