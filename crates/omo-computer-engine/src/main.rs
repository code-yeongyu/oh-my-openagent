//! The omo-computer-engine binary: router, entry modes, exposure bridge, MCP shim, daemon and launcher.

// It panics when the host is gone and took the pipe with it; `omo_computer_core::log` does not.
#![deny(clippy::print_stderr)]

mod cli;
#[cfg(any(windows, target_os = "macos", test))]
mod desktop;
mod hello;
mod launch;
#[cfg(target_os = "macos")]
mod macos;
mod route;
mod rpc;
mod running;
mod schema;
mod selftest;
mod stdio;
#[cfg(any(windows, test))]
mod win32;

#[cfg(not(target_os = "macos"))]
use std::io::{self, BufRead, Write};
use std::process::ExitCode;

#[cfg(not(target_os = "macos"))]
use omo_computer_backend_macos::permissions::MacosPermissions;

use cli::Mode;
use launch::Launch;

fn main() -> ExitCode {
    let launch = Launch::take();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mode = match cli::parse(&args) {
        Ok(mode) => mode,
        Err(message) => {
            omo_computer_core::log::line(format_args!("{message}\n{}", cli::USAGE));
            return ExitCode::from(2);
        }
    };
    match mode {
        Mode::Version => {
            println!("omo-computer-engine {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Mode::Schema => schema::run(),
        Mode::Selftest { json } => selftest::run(json),
        // Another host has no Mac to drive, and still answers what a Mac would need.
        #[cfg(not(target_os = "macos"))]
        Mode::Stdio
            if launch.get(route::BACKEND_SEAM).as_deref()
                == Some(omo_computer_backend_macos::backend::MACOS_BACKEND) =>
        {
            if let Err(error) = route::validate(launch.vars()) {
                omo_computer_core::log::line(format_args!("omo-computer-engine: {error}"));
                return ExitCode::from(2);
            }
            match serve_diagnosis(MacosPermissions::at_process_launch()) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    omo_computer_core::log::line(format_args!(
                        "omo-computer-engine: diagnosis: {error}"
                    ));
                    ExitCode::FAILURE
                }
            }
        }
        Mode::Stdio => stdio::run(&launch),
    }
}

// No desktop session or control surface exists on this permission-only route.
#[cfg(not(target_os = "macos"))]
fn serve_diagnosis(permissions: MacosPermissions) -> io::Result<()> {
    let mut output = io::stdout().lock();
    for line in io::stdin().lock().split(b'\n') {
        let line = line?;
        if line.trim_ascii().is_empty() {
            continue;
        }
        if let Some(reply) = rpc::handle_diagnosis(&permissions, &line) {
            writeln!(output, "{reply}")?;
            output.flush()?;
        }
    }
    Ok(())
}
