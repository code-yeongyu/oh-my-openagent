//! The capture helper's pipe with a real child behind it.

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::InputGuard;

use crate::capture::helper::{HelperOutput, HelperRequest, LineHelper, ShotTarget};
use crate::capture::seam::CaptureHelper;
use crate::capture::types::CaptureFault;
use crate::guard::tests::kit::{key, policy, Desk, ESCAPE, KEY_DOWN};

fn shot() -> HelperRequest {
    HelperRequest::Screenshot {
        id: 1,
        target: ShotTarget::Display { display: 1 },
        cursor: false,
        exclude: Vec::new(),
    }
}

#[test]
fn escape_does_not_wait_for_a_capture_helper_that_stopped_answering() {
    let desk = Desk::new();
    let mut guard = desk.guard();
    guard.arm(policy(false)).expect("armed");
    let mut child = Command::new("/bin/sh")
        .args(["-c", "read -r request; read -r forever"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("child");
    let output = child.stdout.take().expect("stdout");
    let output = HelperOutput::read_from(output, guard.view()).expect("reader");
    let mut helper = LineHelper::new(output, child.stdin.take().expect("stdin"));
    let user = std::thread::spawn(move || {
        assert!(!desk.press_now(key(KEY_DOWN, ESCAPE)), "withheld");
        Instant::now()
    });
    assert!(matches!(
        helper.call(&shot()),
        Err(CaptureFault::HelperGone)
    ));
    let pressed = user.join().expect("the user");
    assert!(pressed.elapsed() < Duration::from_millis(500));
    assert!(helper.needs_restart(), "a late reply is never read");
    child.kill().expect("kill");
    child.wait().expect("reaped");
}
