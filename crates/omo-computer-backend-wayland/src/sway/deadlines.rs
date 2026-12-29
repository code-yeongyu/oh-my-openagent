use super::*;
use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::mpsc::channel;
use std::time::Duration;

#[test]
fn a_full_backlog_cannot_block_selection() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ipc");
    let listener = UnixListener::bind(&path).unwrap();
    rustix::net::listen(&listener, 0).unwrap();
    let _queued = UnixStream::connect(&path).unwrap();
    let (tx, rx) = channel();
    let worker = std::thread::spawn(move || {
        let (display, _other) = UnixStream::pair().unwrap();
        let socket = SwaySocket::new(&path, &display).unwrap();
        let _ = tx.send(socket.get_tree().is_err());
    });
    let result = rx.recv_timeout(Duration::from_secs(3));
    drop(listener);
    worker.join().unwrap();
    assert_eq!(result, Ok(true));
}

#[test]
fn header_and_payload_share_one_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ipc");
    let listener = UnixListener::bind(&path).unwrap();
    let (display, _other) = UnixStream::pair().unwrap();
    let socket = SwaySocket::new(&path, &display).unwrap();
    let (tx, rx) = channel();
    let client = std::thread::spawn(move || {
        let _ = tx.send(socket.get_tree());
    });
    crate::deadline::Deadline::start()
        .wait(&listener, rustix::event::PollFlags::IN)
        .unwrap();
    let (mut stream, _) = listener.accept().unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut request = [0; 14];
    stream.read_exact(&mut request).unwrap();
    let delay = Duration::from_millis(1350);
    assert!(rx.recv_timeout(delay).is_err());
    stream.write_all(b"i3-ipc\x01\0\0\0\x04\0\0\0").unwrap();
    let result = rx.recv_timeout(delay);
    drop(stream);
    client.join().unwrap();
    assert_eq!(
        result.unwrap().unwrap_err().kind(),
        std::io::ErrorKind::TimedOut
    );
}

#[test]
fn oversized_reply_is_rejected_at_the_header() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ipc");
    let listener = UnixListener::bind(&path).unwrap();
    let (display, _other) = UnixStream::pair().unwrap();
    let socket = SwaySocket::new(&path, &display).unwrap();
    let client = std::thread::spawn(move || socket.get_tree());
    crate::deadline::Deadline::start()
        .wait(&listener, rustix::event::PollFlags::IN)
        .unwrap();
    let (mut stream, _) = listener.accept().unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut request = [0; 14];
    stream.read_exact(&mut request).unwrap();
    assert_eq!(&request, b"i3-ipc\0\0\0\0\x04\0\0\0");
    stream
        .write_all(b"i3-ipc\xff\xff\xff\xff\x04\0\0\0")
        .unwrap();
    assert_eq!(
        client.join().unwrap().unwrap_err().kind(),
        std::io::ErrorKind::InvalidData
    );
}
