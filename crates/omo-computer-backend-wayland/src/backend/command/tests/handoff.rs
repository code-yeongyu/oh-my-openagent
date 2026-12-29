//! The foreign listener must belong to a different process: two sockets bound by the
//! same test process have identical credentials, just like one sway's display and IPC.
use super::*;
use rustix::io::{fcntl_getfd, FdFlags};
use std::io::Write;
use std::os::fd::AsFd;
use std::os::unix::fs::symlink;
use std::time::Duration;

const LISTEN: &str = "OMO_WAYLAND_TEST_LISTEN";

#[test]
fn a_foreign_display_or_replacement_never_starts_the_child() {
    // Re-enter this test in a child and signal once its listener is bound.
    if let Some(path) = std::env::var_os(LISTEN) {
        let _listener = UnixListener::bind(path).unwrap();
        let mut pipe = UnixStream::from(io::stdin().as_fd().try_clone_to_owned().unwrap());
        pipe.write_all(&[1]).unwrap();
        pipe.read_exact(&mut [0]).unwrap();
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let foreign = dir.path().join("foreign");
    let (mut pipe, child_pipe) = UnixStream::pair().unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .arg("--exact")
        .arg("backend::command::tests::handoff::a_foreign_display_or_replacement_never_starts_the_child")
        .env(LISTEN, &foreign)
        .stdout(Stdio::null())
        .stdin(Stdio::from(OwnedFd::from(child_pipe)))
        .spawn()
        .unwrap();
    pipe.set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    pipe.read_exact(&mut [0]).unwrap();

    let ipc = selected();
    let marker = dir.path().join("started");
    let check = |display: &Path, kind| {
        let mut runner = ProcessRunner { display, ipc: &ipc };
        let args = [
            "-c".into(),
            r#": > "$1""#.into(),
            "child".into(),
            marker.display().to_string(),
        ];
        assert_eq!(runner.run("sh", &args).unwrap_err().kind(), kind);
        assert!(!marker.exists());
    };
    let display = dir.path().join("display");
    check(&display, io::ErrorKind::NotFound);
    check(&foreign, io::ErrorKind::PermissionDenied);
    let _ours = UnixListener::bind(&display).unwrap();
    let alias = dir.path().join("alias");
    symlink(&display, &alias).unwrap();
    ipc.connect(&alias, Deadline::start()).unwrap();
    std::fs::remove_file(&alias).unwrap();
    symlink(&foreign, &alias).unwrap();
    check(&alias, io::ErrorKind::PermissionDenied);
    std::fs::rename(&foreign, &display).unwrap();
    check(&display, io::ErrorKind::PermissionDenied);
    pipe.write_all(&[1]).unwrap();
    assert!(child.wait().unwrap().success());
}

#[test]
fn only_the_selected_child_receives_the_checked_socket() {
    let dir = tempfile::tempdir().unwrap();
    let display = dir.path().join("display");
    let listener = UnixListener::bind(&display).unwrap();
    let ipc = selected();
    let parent = ipc.connect(&display, Deadline::start()).unwrap();
    assert!(fcntl_getfd(&parent).unwrap().contains(FdFlags::CLOEXEC));
    let (mut peer, _) = listener.accept().unwrap();
    // Keep another child alive across the drop. An inherited duplicate would prevent EOF.
    let mut unrelated = Command::new("cat").stdin(Stdio::piped()).spawn().unwrap();
    drop(parent);
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let eof = peer.read(&mut [0]);
    assert!(unrelated.wait().unwrap().success());
    assert_eq!(eof.unwrap(), 0);
    let mut runner = ProcessRunner {
        display: &display,
        ipc: &ipc,
    };
    // Unlink before using the socket. A path-based reconnect could no longer work.
    let args=["-c".into(),r#"test "$WAYLAND_SOCKET" = 0 && test -z "${WAYLAND_DISPLAY+x}" && rm "$1" && printf verified >&0"#.into(),"child".into(),display.display().to_string()];
    runner.run("sh", &args).unwrap();
    Deadline::start().wait(&listener, PollFlags::IN).unwrap();
    let (mut stream, _) = listener.accept().unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let mut data = Vec::new();
    stream.read_to_end(&mut data).unwrap();
    assert_eq!(data, b"verified");
}
