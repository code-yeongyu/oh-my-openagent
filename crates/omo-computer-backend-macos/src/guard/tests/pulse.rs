use std::time::{Duration, Instant};

use crate::guard::pulse::Pulse;

#[test]
fn a_thread_is_stalled_once_its_last_beat_is_half_a_second_old() {
    let start = Instant::now();
    let at = |ms| start + Duration::from_millis(ms);
    let pulse = Pulse::new(start);
    assert!(!pulse.is_stalled(at(499)));
    assert!(pulse.is_stalled(at(500)), "it never ran");
    pulse.beat(at(700));
    assert!(!pulse.is_stalled(at(1_199)));
    assert!(pulse.is_stalled(at(1_200)));
    pulse.beat(at(1_300));
    assert!(!pulse.is_stalled(at(1_250)), "a beat after the question");
}
