//! How a guarded lease ends, and what its guard lets through, for every input. Kani proves it, on the
//! compiler it brings along:
//!
//! ```sh
//! cargo kani -p omo-computer-session
//! ```

use omo_computer_core::backend::input_guard::{
    GuardInput, GuardPolicy, GuardSignal, GuardVerdict, InputKind,
};

use super::outranking;
use crate::presence::LeaseEnd;

#[kani::proof]
fn the_users_last_word_outranks_every_end_but_a_stop() {
    let asked: LeaseEnd = kani::any();
    let seen: Option<LeaseEnd> = kani::any();
    let heard: Option<GuardSignal> = kani::any();
    let end = outranking(asked, seen, heard);

    let is_escaped = seen == Some(LeaseEnd::Escape) || heard == Some(GuardSignal::Escape);
    let is_taken = seen == Some(LeaseEnd::Takeover) || heard == Some(GuardSignal::Human);
    if asked == LeaseEnd::Stop {
        assert!(end == LeaseEnd::Stop, "a stop is never replaced");
    } else if is_escaped {
        assert!(end == LeaseEnd::Escape, "an Escape outranks the rest");
    } else if !is_taken {
        assert!(end == asked, "without the user the session's own end holds");
    } else {
        assert!(
            end == LeaseEnd::Takeover || (asked == LeaseEnd::Escape && end == asked),
            "the user's input ends the lease as a takeover"
        );
    }
    kani::cover!(end == LeaseEnd::Stop && is_escaped);
    kani::cover!(end == LeaseEnd::Escape && asked == LeaseEnd::Release);
    kani::cover!(end == LeaseEnd::Takeover && asked == LeaseEnd::Release);
    kani::cover!(end == LeaseEnd::Idle);
}

#[kani::proof]
fn only_the_engines_own_input_passes_the_guard() {
    let policy: GuardPolicy = kani::any();
    let input: GuardInput = kani::any();
    let verdict = policy.judge(input);

    let is_engines = policy.engine_tag.is_some() && input.tag == policy.engine_tag;
    assert!((verdict == GuardVerdict::Pass) == is_engines, "who passes");
    if !is_engines && input.kind == InputKind::Escape {
        assert!(
            verdict == GuardVerdict::End(GuardSignal::Escape),
            "an Escape ends the lease, also one that holds the input"
        );
    }
    kani::cover!(is_engines && input.kind == InputKind::Escape);
    kani::cover!(policy.hold && verdict == GuardVerdict::End(GuardSignal::Escape));
    kani::cover!(policy.engine_tag.is_none() && input.tag.is_none());
}
