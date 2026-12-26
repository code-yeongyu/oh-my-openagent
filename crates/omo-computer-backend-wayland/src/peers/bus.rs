//! A session bus of the test's own.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};

pub struct Bus {
    daemon: Child,
    pub address: String,
    _dir: tempfile::TempDir,
}

impl Bus {
    /// Starts nothing by itself: nobody is there but who connects.
    pub fn start() -> Self {
        Self::with("")
    }

    /// Told to start `service`, this bus says it is under way. Who takes the name later is that service.
    pub fn starting(service: &str) -> Self {
        Self::with(service)
    }

    fn with(service: &str) -> Self {
        let dir = tempfile::tempdir().expect("bus directory");
        let config = dir.path().join("bus.conf");
        // Its own service directory only: nothing of the host's desktop can be started on it.
        let services = dir.path().join("services");
        std::fs::create_dir(&services).expect("service directory");
        if !service.is_empty() {
            // A program that ends well has gone to the background, as far as the bus knows.
            let file = format!("[D-BUS Service]\nName={service}\nExec=/bin/true\n");
            std::fs::write(services.join(format!("{service}.service")), file).expect("a service");
        }
        let text = format!(
            r#"<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path={}</listen><auth>EXTERNAL</auth>
<servicedir>{}</servicedir>
<policy context="default"><allow send_destination="*" eavesdrop="true"/>
<allow eavesdrop="true"/><allow own="*"/></policy></busconfig>"#,
            dir.path().join("bus").display(),
            services.display()
        );
        std::fs::write(&config, text).expect("bus configuration");
        let mut daemon = Command::new("dbus-daemon")
            .arg(format!("--config-file={}", config.display()))
            .args(["--nofork", "--print-address=1"])
            .stdout(Stdio::piped())
            .spawn()
            .expect("dbus-daemon");
        let mut address = String::new();
        BufReader::new(daemon.stdout.take().expect("its output"))
            .read_line(&mut address)
            .expect("the bus address");
        assert!(address.starts_with("unix:"), "no bus: {address:?}");
        Self {
            daemon,
            address: address.trim().to_owned(),
            _dir: dir,
        }
    }
}

impl Drop for Bus {
    fn drop(&mut self) {
        let _ = self.daemon.kill();
        let _ = self.daemon.wait();
    }
}
