//! Drives the X11 backend on a live display; see `linux.rs`. X11 is a Linux backend, so there is
//! nothing to run elsewhere.

#[cfg(target_os = "linux")]
mod linux;

#[cfg(target_os = "linux")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    linux::run()
}

#[cfg(not(target_os = "linux"))]
fn main() {}
