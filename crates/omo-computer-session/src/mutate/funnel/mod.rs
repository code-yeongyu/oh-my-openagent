//! `Session::mutate`: the stages in order. No OS call precedes the marker write, and no stage
//! retries.
//!
//! One file per stage: `admit` (gate, busy wait, readmission, lease commit), `send` (permit,
//! marker recovery, last pass, marker write, delivery, settle) and `finish` (the reply or the
//! refusal the delivery outcome becomes).

use std::hash::{BuildHasher, Hasher};

use omo_computer_core::backend::Route;

mod admit;
mod binding;
mod delivered;
mod finish;
mod last_pass;
mod lock;
mod readmit;
mod refusal;
mod send;

/// Row 22's admission outcome and per-call settings, and row 21's audit binding, carried into
/// the send stages.
struct Held {
    admission: crate::intervention::Admission,
    policy: omo_computer_core::settings::Intervention,
    object: bool,
    hold_limits: crate::intervention::HoldLimits,
    target: Option<String>,
    binding: Option<(bool, Option<Vec<u8>>)>,
    /// The call's pause ceiling in object mode; the takeover hold is checked again under it
    /// right before delivery (review M2 of #13355).
    pausing: Option<u64>,
    /// The route the funnel resolved before planning (review M1 of #13788).
    route: Route,
}

fn mint_call_id() -> String {
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u32(std::process::id());
    format!("engine-{:016x}", hasher.finish())
}
