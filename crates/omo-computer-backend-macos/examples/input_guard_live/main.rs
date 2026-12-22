//! Hosted acceptance of the lease input guard with real input: a second process posts keys and
//! clicks at an app of its own while a guard is up, and the guard is stopped, frozen and killed
//! while it withholds them. `computer-live-macos-probe.yml` runs this (`input-guard`).
//!
//! It posts real input, so every post first asks macOS whether this login session has the console.
//! Outside a hosted runner it runs only in a session that says it is disposable.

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
mod stop_cases;
#[cfg(target_os = "macos")]
mod stop_process;

#[cfg(target_os = "macos")]
fn main() -> Result<(), String> {
    let is = |name: &str, value: &str| std::env::var(name).as_deref() == Ok(value);
    if !is("RUNNER_ENVIRONMENT", "github-hosted") && !is("OMO_COMPUTER_QA_SESSION", "1") {
        return Err(
            "real input needs a hosted runner or a disposable QA session; nothing was posted"
                .into(),
        );
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["run", fixture] => cases::run(fixture),
        ["listen-only-control", fixture] => cases::listen_only_control(fixture),
        ["stop-chord", fixture] => stop_cases::run(fixture),
        ["stop-chord-ungranted"] => stop_cases::ungranted(),
        ["stop"] => stop_process::serve(),
        ["guard", policy] => guard_process::serve(*policy == "hold"),
        ["post", what @ ..] => post::serve(what),
        _ => Err("usage: input_guard_live run|listen-only-control|stop-chord <fixture> | stop-chord-ungranted".into()),
    }
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("input_guard_live: macOS only");
    std::process::exit(2);
}
