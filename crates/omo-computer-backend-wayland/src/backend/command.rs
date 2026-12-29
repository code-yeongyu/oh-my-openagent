//! Bound both stdout and exit: a stopped grim may keep its pipe open or close it first.
use crate::deadline::Deadline;
use rustix::event::PollFlags;
use rustix::fs::{fcntl_getfl, fcntl_setfl, OFlags};
use rustix::process::{pidfd_open, Pid, PidfdFlags};
use std::io::{self, Read};
use std::process::{Child, Command, Stdio};

pub trait CommandRunner {
    fn run(&mut self, program: &str, args: &[String]) -> io::Result<Vec<u8>>;
}

pub struct ProcessRunner(pub std::path::PathBuf);
impl CommandRunner for ProcessRunner {
    fn run(&mut self, program: &str, args: &[String]) -> io::Result<Vec<u8>> {
        let deadline = Deadline::start();
        let mut child = Command::new(program)
            .args(args)
            .env_remove("WAYLAND_SOCKET")
            .env("WAYLAND_DISPLAY", &self.0)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()?;
        let result = collect(&mut child, deadline);
        if result.is_err() {
            let _ = child.kill();
            child.wait()?;
        }
        result
    }
}

fn collect(child: &mut Child, deadline: Deadline) -> io::Result<Vec<u8>> {
    let mut pipe = child.stdout.take().expect("piped stdout");
    fcntl_setfl(&pipe, fcntl_getfl(&pipe)? | OFlags::NONBLOCK)?;
    let mut bytes = Vec::new();
    let mut buf = [0; 16384];
    loop {
        deadline.wait(&pipe, PollFlags::IN)?;
        match pipe.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => bytes.extend_from_slice(&buf[..n]),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
                ) =>
            {
                continue
            }
            Err(e) => return Err(e),
        }
    }
    if child.try_wait()?.is_none() {
        let exited = pidfd_open(Pid::from_child(child), PidfdFlags::empty())?;
        deadline.wait(&exited, PollFlags::IN)?;
    }
    let status = child.wait()?;
    if !status.success() {
        return Err(io::Error::other(status.to_string()));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stalled_child_is_killed_and_reaped() {
        for redirect in ["", "exec 1>&-;"] {
            check_stalled(redirect);
        }
    }

    fn check_stalled(redirect: &str) {
        let dir = tempfile::tempdir().unwrap();
        let fifo = dir.path().join("fifo");
        let pid = dir.path().join("pid");
        use rustix::fs::{mknodat, FileType, Mode, CWD};
        mknodat(CWD, &fifo, FileType::Fifo, Mode::RUSR | Mode::WUSR, 0).unwrap();
        let args = [
            "-c".into(),
            format!(r#"{redirect} echo $$ > "$1"; read -r line < "$2""#),
            "test".into(),
            pid.display().to_string(),
            fifo.display().to_string(),
        ];
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let _ = tx.send(ProcessRunner("unused".into()).run("sh", &args));
        });
        let outcome = rx.recv_timeout(std::time::Duration::from_secs(4));
        if outcome.is_err() {
            let _ = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&fifo)
                .unwrap();
        }
        worker.join().unwrap();
        assert_eq!(
            outcome.unwrap().unwrap_err().kind(),
            std::io::ErrorKind::TimedOut
        );
        let id = std::fs::read_to_string(pid).unwrap();
        assert!(!std::path::Path::new(&format!("/proc/{}", id.trim())).exists());
    }
}
