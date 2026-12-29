//! Each GET_TREE has its own connection. A late reply can never become the next listing.
use crate::deadline::Deadline;
use rustix::event::PollFlags;
use rustix::net::{sockopt::socket_peercred, UCred};
use std::io::{self, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

const REQUEST: &[u8; 14] = b"i3-ipc\0\0\0\0\x04\0\0\0";
const REPLY_LIMIT: usize = 16 * 1024 * 1024;

pub trait SwayIpc: Send {
    fn get_tree(&self) -> io::Result<Vec<u8>>;
}

pub struct SwaySocket {
    path: PathBuf,
    peer: UCred,
}

impl SwaySocket {
    pub fn new(path: &Path, display: &UnixStream) -> io::Result<Self> {
        Ok(Self {
            path: path.to_owned(),
            peer: socket_peercred(display)?,
        })
    }

    /// Both IPC and screencopy must reach the compositor that owns the screen connection.
    pub fn connect(&self, path: &Path, deadline: Deadline) -> io::Result<UnixStream> {
        let stream = deadline.connect(path)?;
        let peer = socket_peercred(&stream)?;
        if peer.pid != self.peer.pid || peer.uid != self.peer.uid {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(stream)
    }
}

impl SwayIpc for SwaySocket {
    fn get_tree(&self) -> io::Result<Vec<u8>> {
        let deadline = Deadline::start();
        let mut stream = self.connect(&self.path, deadline)?;
        let mut request = &REQUEST[..];
        while !request.is_empty() {
            deadline.wait(&stream, PollFlags::OUT)?;
            match stream.write(request) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => request = &request[n..],
                Err(e) if retry(&e) => continue,
                Err(e) => return Err(e),
            }
        }
        let mut header = [0; 14];
        read(&mut stream, &mut header, deadline)?;
        let length = u32::from_le_bytes(header[6..10].try_into().expect("four bytes")) as usize;
        if header[..6] != REQUEST[..6] || header[10..] != REQUEST[10..] || length > REPLY_LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut reply = vec![0; length];
        read(&mut stream, &mut reply, deadline)?;
        Ok(reply)
    }
}
fn retry(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
    )
}
fn read(stream: &mut UnixStream, mut bytes: &mut [u8], deadline: Deadline) -> io::Result<()> {
    while !bytes.is_empty() {
        deadline.wait(stream, PollFlags::IN)?;
        match stream.read(bytes) {
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => bytes = &mut bytes[n..],
            Err(e) if retry(&e) => continue,
            Err(e) => return Err(e),
        }
    }
    deadline.remaining().map(|_| ())
}
