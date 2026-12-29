//! A single monotonic budget, including every short read and interrupted poll.
use rustix::event::{poll, PollFd, PollFlags, Timespec};
use rustix::fd::AsFd;
use rustix::io::Errno;
use rustix::net::{self, AddressFamily, SocketAddrUnix, SocketFlags, SocketType};
use std::io;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

#[derive(Clone, Copy)]
pub struct Deadline(Instant);
impl Deadline {
    pub fn start() -> Self {
        Self(Instant::now() + Duration::from_secs(2))
    }
    pub fn remaining(self) -> io::Result<Duration> {
        self.0
            .checked_duration_since(Instant::now())
            .ok_or(io::ErrorKind::TimedOut.into())
    }
    pub fn wait(self, fd: &impl AsFd, events: PollFlags) -> io::Result<()> {
        loop {
            let left =
                Timespec::try_from(self.remaining()?).map_err(|_| io::ErrorKind::InvalidInput)?;
            match poll(&mut [PollFd::new(fd, events)], Some(&left)) {
                Err(Errno::INTR) => continue,
                Err(e) => return Err(e.into()),
                Ok(0) => return Err(io::ErrorKind::TimedOut.into()),
                Ok(_) => return self.remaining().map(|_| ()),
            }
        }
    }
    pub fn connect(self, path: &Path) -> io::Result<UnixStream> {
        let fd = net::socket_with(
            AddressFamily::UNIX,
            SocketType::STREAM,
            SocketFlags::NONBLOCK | SocketFlags::CLOEXEC,
            None,
        )?;
        match net::connect(&fd, &SocketAddrUnix::new(path)?) {
            Ok(()) => {}
            Err(Errno::INPROGRESS) => {
                self.wait(&fd, PollFlags::OUT)?;
                net::sockopt::socket_error(&fd)??;
            }
            // Linux returns EAGAIN for a full Unix listen queue. Nothing is pending.
            Err(e) => return Err(e.into()),
        }
        self.remaining()?;
        Ok(UnixStream::from(fd))
    }
}
