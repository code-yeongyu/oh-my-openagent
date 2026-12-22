//! The persistent capture helper process: `omo-computer-capture-helper` beside the engine
//! (or `OMO_COMPUTER_CAPTURE_HELPER`), started on first use and restarted when it exited or
//! its pipe lost the reply framing.

use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};

use crate::capture::helper::{HelperOutput, LineHelper};
use crate::capture::seam::CaptureHelper;
use crate::capture::types::CaptureFault;
use crate::guard::GuardView;

pub const HELPER_NAME: &str = "omo-computer-capture-helper";
pub const HELPER_ENV: &str = "OMO_COMPUTER_CAPTURE_HELPER";

type Pipe = LineHelper<HelperOutput, ChildStdin>;

/// The running helper and its pipe.
#[derive(Default)]
pub struct HelperProcess {
    running: Option<(Child, Pipe)>,
    guard: GuardView,
}

pub(crate) fn path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os(HELPER_ENV) {
        return Some(PathBuf::from(path));
    }
    let engine = std::env::current_exe().ok()?;
    Some(engine.parent()?.join(HELPER_NAME))
}

impl HelperProcess {
    pub const fn new(guard: GuardView) -> Self {
        Self {
            running: None,
            guard,
        }
    }

    /// Ends the helper. It may hang, so it is not asked to.
    fn end(&mut self) {
        if let Some((mut child, _)) = self.running.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub(super) fn live_pid(&mut self) -> std::io::Result<Option<u32>> {
        let Some((child, _)) = &mut self.running else {
            return Ok(None);
        };
        Ok(child.try_wait()?.is_none().then(|| child.id()))
    }

    /// The helper's pipe, (re)starting it when needed.
    ///
    /// # Errors
    /// [`CaptureFault::HelperGone`] when it cannot be started.
    pub fn pipe(&mut self) -> Result<&mut dyn CaptureHelper, CaptureFault> {
        let stale = self.running.as_mut().is_none_or(|(child, pipe)| {
            pipe.needs_restart() || !matches!(child.try_wait(), Ok(None))
        });
        if stale {
            self.end();
            let mut child = Command::new(path().ok_or(CaptureFault::HelperGone)?)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|_| CaptureFault::HelperGone)?;
            let stdin = child.stdin.take().ok_or(CaptureFault::HelperGone)?;
            let stdout = child.stdout.take().ok_or(CaptureFault::HelperGone)?;
            let output = HelperOutput::read_from(stdout, self.guard.clone())
                .map_err(|_| CaptureFault::HelperGone)?;
            self.running = Some((child, LineHelper::new(output, stdin)));
        }
        let (_, pipe) = self.running.as_mut().ok_or(CaptureFault::HelperGone)?;
        Ok(pipe)
    }
}

impl Drop for HelperProcess {
    fn drop(&mut self) {
        self.end();
    }
}
