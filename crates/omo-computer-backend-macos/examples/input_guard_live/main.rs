//! Hosted acceptance of the lease input guard with real input: a second process posts keys and
//! clicks at an app of its own while a guard is up, and the guard is stopped, frozen and killed
//! while it withholds them. `computer-live-macos-probe.yml` runs this (`input-guard`).
//!
//! It posts real input, so every post first asks macOS whether this login session has the console.

#[cfg(target_os = "macos")]
mod app;
#[cfg(target_os = "macos")]
mod cases;
#[cfg(target_os = "macos")]
mod guard_process;
#[cfg(target_os = "macos")]
mod lease;
#[cfg(target_os = "macos")]
mod post;

#[cfg(target_os = "macos")]
fn main() -> Result<(), String> {
    if std::env::var("RUNNER_ENVIRONMENT").as_deref() != Ok("github-hosted") {
        return Err("real input runs on a hosted runner only; nothing was posted".into());
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["run", fixture] => cases::run(fixture),
        ["listen-only-control", fixture] => cases::listen_only_control(fixture),
        ["guard", policy] => guard_process::serve(*policy == "hold"),
        ["post", what @ ..] => post::serve(what),
        _ => Err("usage: input_guard_live run|listen-only-control <fixture>".into()),
    }
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("input_guard_live: macOS only");
    std::process::exit(2);
}
