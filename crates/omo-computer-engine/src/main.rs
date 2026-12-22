//! The omo-computer-engine binary: router, entry modes, exposure bridge, MCP shim, daemon and launcher.

mod cli;
mod hello;
mod route;
mod rpc;
mod schema;
mod selftest;
mod stdio;
#[cfg(any(windows, test))]
mod win32;

use std::io::{self, BufRead, Write};
use std::process::ExitCode;

use omo_computer_backend_macos::permissions::MacosPermissions;

use cli::Mode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mode = match cli::parse(&args) {
        Ok(mode) => mode,
        Err(message) => {
            eprintln!("{message}\n{}", cli::USAGE);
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
        Mode::Stdio if std::env::var(route::BACKEND_SEAM).as_deref() == Ok("macos") => {
            let vars: Vec<_> = std::env::vars().collect();
            if let Err(error) = route::validate(&vars) {
                eprintln!("omo-computer-engine: {error}");
                return ExitCode::from(2);
            }
            match serve_diagnosis(MacosPermissions::at_process_launch()) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("omo-computer-engine: diagnosis: {error}");
                    ExitCode::FAILURE
                }
            }
        }
        Mode::Stdio => stdio::run(),
    }
}

// No desktop session or control surface exists on this permission-only route.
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
