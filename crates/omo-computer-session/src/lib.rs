//! The mutate funnel, pre-input marker, audit, refs registry, settle, frames, consent and verbs.

// They panic when the host is gone and took the pipe with it; `omo_computer_core::log` does not.
#![cfg_attr(not(test), deny(clippy::print_stderr, clippy::print_stdout))]

mod apps;
pub mod attribution;
pub mod audit;
pub mod batch;
pub mod budget;
pub mod consent;
pub mod diff;
mod displays;
mod elements;
pub mod epoch;
pub mod frames;
pub mod grant;
pub mod intervention;
pub mod lease;
mod listing;
pub mod liveness;
pub mod lock;
pub mod marker;
pub mod mutate;
pub mod observe;
pub mod pause;
mod pointer;
pub mod presence;
pub mod preview;
pub mod refs;
pub mod reservation;
mod session;
pub mod session_state;
pub mod settle;
mod stop_path;
pub mod telemetry;
#[cfg(test)]
mod test_process;
pub mod trace;
mod wait_for;

pub use epoch::EpochChanged;
pub use frames::CapturedFrame;
pub use mutate::{Binding, Mutation, Refused, SecureInputProbe, SecureProbe, Stamps};
pub use refs::{RefRegistry, Unresolved};
pub use session::{legacy_capabilities, Session, NOT_OPEN, NO_GLOBAL_LISTENER, POINT_REQUIRED};
