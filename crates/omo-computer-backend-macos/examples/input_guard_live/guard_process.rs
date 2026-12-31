//! A guard in a process of its own, so that it can be stopped and killed while it withholds input.

use std::ffi::CStr;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

use omo_computer_backend_macos::guard::MacInputGuard;
use omo_computer_core::backend::input_guard::{GuardPolicy, InputGuard};
use omo_computer_core::backend::BackendResult;

/// The tag this guard takes for its engine's.
pub const TAG: i64 = 0x5EED_0006;

/// What a process of this program says for a poll that was refused. The refusal itself is on stderr.
pub const REFUSED: &str = "refused";

const SEES_INPUT: Duration = Duration::from_secs(5);

unsafe extern "C" {
    fn thread_suspend(thread: libc::mach_port_t) -> libc::c_int;
    static mach_task_self_: libc::mach_port_t;
}

/// Suspends the tap thread of that name, as a debugger would.
pub fn freeze(tap: &CStr) -> Result<(), String> {
    let mut threads = std::ptr::null_mut();
    let mut count = 0;
    // SAFETY: valid out-pointers; the array it returns is read within `count` and leaked, once.
    let threads = unsafe {
        if libc::task_threads(mach_task_self_, &raw mut threads, &raw mut count) != 0 {
            return Err("no thread list".into());
        }
        std::slice::from_raw_parts(threads, count as usize)
    };
    for thread in threads {
        let mut name = [0; 64];
        // SAFETY: a live thread of this process and a buffer of the stated size; the name is
        // NUL-terminated on success.
        let is_tap = unsafe {
            let pthread = libc::pthread_from_mach_thread_np(*thread);
            pthread != 0
                && libc::pthread_getname_np(pthread, name.as_mut_ptr(), name.len()) == 0
                && CStr::from_ptr(name.as_ptr()) == tap
        };
        if is_tap {
            // SAFETY: a live thread of this process that waits for events and holds no lock.
            return match unsafe { thread_suspend(*thread) } {
                0 => Ok(()),
                code => Err(format!("thread_suspend answered {code}")),
            };
        }
    }
    Err("no such tap thread".into())
}

/// The answer to a poll, one of a few fixed words.
pub fn said<T: std::fmt::Debug>(poll: BackendResult<T>) -> String {
    match poll {
        Ok(seen) => format!("Ok({seen:?})"),
        Err(refusal) => {
            eprintln!("poll: {refusal:?}");
            REFUSED.into()
        }
    }
}

/// Arms a guard and answers one line per command until its input closes.
pub fn serve(hold: bool) -> Result<(), String> {
    let mut guard = MacInputGuard::open();
    let policy = GuardPolicy {
        engine_tag: Some(TAG.cast_unsigned()),
        hold,
    };
    guard
        .arm(policy)
        .map_err(|refusal| format!("{refusal:?}"))?;
    println!("armed");
    for line in std::io::stdin().lines() {
        match line.map_err(|error| error.to_string())?.as_str() {
            "poll" => println!("{}", said(guard.poll())),
            "freeze" => println!("{:?}", freeze(c"omo-computer-guard")),
            "disarm" => {
                let _signal = guard.disarm();
                println!("disarmed");
            }
            other => return Err(format!("unknown command {other}")),
        }
    }
    Ok(())
}

pub struct GuardProcess {
    child: Child,
    commands: ChildStdin,
    answers: BufReader<ChildStdout>,
}

impl GuardProcess {
    pub fn arm(policy: &str) -> Result<Self, String> {
        Self::start(&["guard", policy])
    }

    /// This program in the role `args` name, once it says that it is armed.
    pub fn start(args: &[&str]) -> Result<Self, String> {
        let me = std::env::current_exe().map_err(|error| error.to_string())?;
        let mut child = Command::new(me)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|error| error.to_string())?;
        let (Some(commands), Some(answers)) = (child.stdin.take(), child.stdout.take()) else {
            return Err("no pipes to the guard".into());
        };
        let mut process = Self {
            child,
            commands,
            answers: BufReader::new(answers),
        };
        match process.answer()?.as_str() {
            "armed" => Ok(process),
            other => Err(format!("the guard did not arm: {other}")),
        }
    }

    fn answer(&mut self) -> Result<String, String> {
        let mut line = String::new();
        self.answers
            .read_line(&mut line)
            .map_err(|error| error.to_string())?;
        if !line.ends_with('\n') {
            return Err(format!("the process ended within an answer: {line:?}"));
        }
        Ok(line.trim_end().to_owned())
    }

    pub fn ask(&mut self, command: &str) -> Result<String, String> {
        writeln!(self.commands, "{command}").map_err(|error| error.to_string())?;
        self.answer()
    }

    /// Waits for the guard to see the input that ends the lease, or for the listener to hear the chord
    /// or go deaf.
    pub fn ended_by(&mut self) -> Result<String, String> {
        let give_up = Instant::now() + SEES_INPUT;
        loop {
            let poll = self.ask("poll")?;
            match poll.as_str() {
                "Ok(None)" | "Ok(false)" => {}
                "Ok(true)" | "Ok(Some(Escape))" | "Ok(Some(Human))" | REFUSED => return Ok(poll),
                other => return Err(format!("no answer to a poll: {other}")),
            }
            if Instant::now() >= give_up {
                return Err("the guard saw nothing".into());
            }
        }
    }

    /// Kills it as a crash would: nothing in it runs again.
    pub fn kill(&mut self) -> Result<(), String> {
        self.child
            .kill()
            .and_then(|()| self.child.wait())
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    fn signal(&self, signal: libc::c_int) -> Result<libc::pid_t, String> {
        let pid = libc::pid_t::try_from(self.child.id()).map_err(|error| error.to_string())?;
        // SAFETY: this process's own child, which has not been reaped.
        match unsafe { libc::kill(pid, signal) } {
            0 => Ok(pid),
            _ => Err(std::io::Error::last_os_error().to_string()),
        }
    }

    /// Suspends the whole process and returns once it has stopped.
    pub fn stop(&self) -> Result<(), String> {
        let pid = self.signal(libc::SIGSTOP)?;
        let mut status = 0;
        // SAFETY: as above, with a valid out-pointer; a stop is reported without reaping.
        let reported = unsafe { libc::waitpid(pid, &raw mut status, libc::WUNTRACED) };
        if reported == pid && libc::WIFSTOPPED(status) {
            Ok(())
        } else {
            Err(format!("the guard did not stop: {status}"))
        }
    }

    pub fn resume(&self) -> Result<(), String> {
        self.signal(libc::SIGCONT).map(|_| ())
    }
}

impl Drop for GuardProcess {
    fn drop(&mut self) {
        if let Err(error) = self.kill() {
            eprintln!("the guard did not stop: {error}");
        }
    }
}
