//! wtype keyboard input: text through the `zwp_virtual_keyboard_v1` client `wtype` is, over
//! the subprocess seam, typed as one interruptible stroke. wtype owns the keys only while
//! its process lives, so killing the child ends the stroke and the compositor's
//! destroy-on-close releases them. A key held across two calls cannot be delivered this way;
//! the backend refuses key events instead of typing them half-pressed.

use std::io::Write as _;
use std::thread;
use std::time::Duration;

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::intervention::scalars;

use crate::backend::command::{CommandRunner, RunFailure, SpawnedChild};

const WTYPE: &str = "wtype";
/// How long a poll of a running wtype child waits before the caller asks again.
const CHILD_POLL: Duration = Duration::from_millis(10);

/// Proves wtype is installed: it runs and exits non-zero printing its usage when given no
/// arguments, which types nothing.
///
/// # Errors
/// [`RunFailure::Spawn`] when the binary is missing.
pub(crate) fn probe(runner: &mut dyn CommandRunner) -> Result<(), RunFailure> {
    match runner.run(WTYPE, &[]) {
        // wtype printing its usage exits non-zero; the binary exists.
        Ok(_) | Err(RunFailure::Exit { .. }) => Ok(()),
        Err(failure) => Err(failure),
    }
}

/// The refusal of a wtype run that did not deliver: a missing binary sent nothing, a run
/// that failed may have typed part of the text, which reads as delivery uncertain.
fn refused(error: RunFailure) -> Refusal {
    let _ = writeln!(
        std::io::stderr(),
        "omo-computer-backend-wayland: wtype: {}",
        error.message()
    );
    match error {
        RunFailure::Spawn(_) => Refusal::new(EngineCode::Internal, Reason::InputUnsupported),
        RunFailure::Exit { .. } => Refusal::bare(EngineCode::InputFailed),
    }
}

/// The wtype arguments that type `text`.
fn arguments(text: &str) -> Vec<String> {
    if text == "-" {
        // A bare `-` argument would make wtype read stdin instead.
        ["-P", "minus", "-p", "minus"]
            .into_iter()
            .map(str::to_owned)
            .collect()
    } else {
        vec!["--".to_owned(), text.to_owned()]
    }
}

/// One wtype child typing one text.
pub(crate) struct Typing {
    child: Box<dyn SpawnedChild>,
    of: u32,
}

impl Typing {
    /// Launches the child that types `text` (which must not be empty).
    ///
    /// # Errors
    /// `Internal{input_unsupported}` when wtype cannot start, nothing sent; `InputFailed`
    /// when its state cannot be read.
    pub(crate) fn start(runner: &mut dyn CommandRunner, text: &str) -> Result<Self, Refusal> {
        let child = runner.spawn(WTYPE, &arguments(text)).map_err(refused)?;
        Ok(Self {
            child,
            of: scalars(text),
        })
    }

    /// How many Unicode scalars the stroke types.
    #[cfg(test)]
    #[must_use]
    pub(crate) const fn of(&self) -> u32 {
        self.of
    }

    /// Waits one poll step: `None` while wtype still types, `Some(scalars)` once every
    /// scalar went out. How much of a failed run went out is unknowable, so that reads
    /// `InputFailed` (delivery uncertain).
    ///
    /// # Errors
    /// `InputFailed` when wtype exited non-zero or its state cannot be read.
    pub(crate) fn poll(&mut self) -> Result<Option<u32>, Refusal> {
        match self.child.try_wait() {
            Ok(Some(0)) => Ok(Some(self.of)),
            Ok(Some(code)) => Err(refused(RunFailure::Exit {
                program: WTYPE.to_owned(),
                code,
                stderr: String::new(),
            })),
            Ok(None) => {
                thread::sleep(CHILD_POLL);
                Ok(None)
            }
            Err(error) => {
                self.child.kill();
                Err(refused(RunFailure::Exit {
                    program: WTYPE.to_owned(),
                    code: 1,
                    stderr: error.to_string(),
                }))
            }
        }
    }

    /// Ends the stroke: the child is killed and its exited virtual keyboard releases every
    /// key it held.
    pub(crate) fn kill(&mut self) {
        self.child.kill();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peers::sway::{FakeChildState, FakeRunner};

    #[test]
    fn the_probe_reads_a_usage_exit_as_installed_and_a_missing_binary_as_unavailable() {
        let mut runner = FakeRunner::new(vec![FakeRunner::usage()]);
        probe(&mut runner).expect("wtype is installed");
        let mut runner = FakeRunner::new(vec![Err(RunFailure::Spawn("wtype".to_owned()))]);
        assert!(probe(&mut runner).is_err());
        let mut runner = FakeRunner::new(vec![Ok(Vec::new())]);
        probe(&mut runner).expect("a zero exit is installed too");
    }

    #[test]
    fn a_stroke_types_the_text_once_wtype_exits_cleanly() {
        let mut runner = FakeRunner::new(Vec::new());
        let mut typing = Typing::start(&mut runner, "héllo").expect("started");
        assert_eq!(typing.of(), 5, "counted in Unicode scalars");
        assert_eq!(typing.poll().expect("first poll"), Some(5));
        assert_eq!(
            runner.spawns(),
            vec![vec!["--".to_owned(), "héllo".to_owned()]]
        );
        assert_eq!(
            runner.child_states(),
            vec![FakeChildState {
                polls: 1,
                killed: false,
                exit: 0
            }]
        );
    }

    #[test]
    fn a_stroke_reads_running_until_the_child_exits() {
        let mut runner = FakeRunner::new(Vec::new());
        runner.queue_child(3, 0);
        let mut typing = Typing::start(&mut runner, "ab").expect("started");
        assert_eq!(typing.poll().expect("running"), None);
        assert_eq!(typing.poll().expect("still running"), None);
        assert_eq!(typing.poll().expect("exited"), Some(2));
    }

    #[test]
    fn a_lone_dash_is_typed_through_its_keysym() {
        let mut runner = FakeRunner::new(Vec::new());
        let mut typing = Typing::start(&mut runner, "-").expect("started");
        assert_eq!((typing.of(), typing.poll().expect("typed")), (1, Some(1)));
        assert_eq!(
            runner.spawns(),
            vec![vec!["-P", "minus", "-p", "minus"]
                .into_iter()
                .map(str::to_owned)
                .collect::<Vec<_>>()]
        );
    }

    #[test]
    fn a_failed_exit_is_input_failed_and_a_kill_ends_the_child() {
        let mut runner = FakeRunner::new(Vec::new());
        runner.queue_child(1, 1);
        let mut typing = Typing::start(&mut runner, "hello").expect("started");
        assert_eq!(
            typing.poll().expect_err("exit 1"),
            Refusal::bare(EngineCode::InputFailed)
        );
        runner.queue_child(1000, 0);
        let mut typing = Typing::start(&mut runner, "hello").expect("started");
        typing.kill();
        assert_eq!(
            runner.child_states(),
            vec![
                FakeChildState {
                    polls: 1,
                    killed: false,
                    exit: 1
                },
                FakeChildState {
                    polls: 0,
                    killed: true,
                    exit: 1
                },
            ]
        );
    }

    #[test]
    fn a_missing_wtype_is_input_unsupported_with_nothing_sent() {
        let mut runner = FakeRunner::new(Vec::new());
        runner.refuse_spawn();
        assert_eq!(
            Typing::start(&mut runner, "hello").err(),
            Some(Refusal::new(EngineCode::Internal, Reason::InputUnsupported))
        );
    }
}
