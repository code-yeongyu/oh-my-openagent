fn main() {
    // Memory is its owner's only: new files are 0600 and new folders 0700, whatever the caller's umask (omo#15472).
    #[cfg(unix)]
    rustix::process::umask(rustix::fs::Mode::from_raw_mode(0o077));
    let code = omo_memory_file_helper::main_with(
        std::env::args_os().skip(1),
        &mut std::io::stdin().lock(),
        &mut std::io::stdout().lock(),
        &mut std::io::stderr().lock(),
    );
    std::process::exit(code);
}
