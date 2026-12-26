//! The device kept between captures: reused after a frame, replaced after a fault.

use std::cell::Cell;

use crate::capture::device::DeviceSlot;
use crate::capture::types::CaptureFault;

#[test]
fn a_faulted_device_is_never_offered_to_the_next_capture() {
    let made = Cell::new(0);
    let create = || {
        made.set(made.get() + 1);
        Ok(made.get())
    };
    let mut slot = DeviceSlot::default();
    assert_eq!(slot.run(create, |device| Ok(*device)), Ok(1));
    assert_eq!(slot.run(create, |device| Ok(*device)), Ok(1), "reused");
    for (fault, next) in [
        (CaptureFault::ItemUnavailable, 2),
        (CaptureFault::NullFrame, 3),
        (CaptureFault::Timeout, 4),
    ] {
        assert_eq!(slot.run(create, |_| Err::<i32, _>(fault)), Err(fault));
        assert_eq!(slot.run(create, |device| Ok(*device)), Ok(next));
    }
}

#[test]
fn a_device_that_cannot_be_made_runs_no_attempt() {
    let mut slot = DeviceSlot::<i32>::default();
    let outcome = slot.run(
        || Err(CaptureFault::ItemUnavailable),
        |_| -> Result<(), _> { panic!("an attempt without a device") },
    );
    assert_eq!(outcome, Err(CaptureFault::ItemUnavailable));
}
