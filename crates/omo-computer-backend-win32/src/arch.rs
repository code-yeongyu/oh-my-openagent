//! Whether this program runs on the processor it was built for. Windows on ARM64 also runs x64
//! programs, slowly and without a word, so an ARM64 install or test could be the wrong build.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Architecture {
    /// The processor this program was built for.
    pub built: &'static str,
    /// The processor of the machine; `None` when Windows names one this program does not know.
    pub machine: Option<&'static str>,
}

impl Architecture {
    #[must_use]
    pub fn is_native(&self) -> bool {
        self.machine == Some(self.built)
    }
}

/// The Rust name of a PE machine type.
#[cfg(any(windows, test))]
const fn name(machine: u16) -> Option<&'static str> {
    match machine {
        0x8664 => Some("x86_64"),
        0xAA64 => Some("aarch64"),
        0x014C => Some("x86"),
        _ => None,
    }
}

/// What this program was built for and what it runs on.
#[cfg(windows)]
#[must_use]
pub fn read() -> Architecture {
    use windows::Win32::System::SystemInformation::IMAGE_FILE_MACHINE;
    use windows::Win32::System::Threading::{GetCurrentProcess, IsWow64Process2};

    let mut process = IMAGE_FILE_MACHINE::default();
    let mut machine = IMAGE_FILE_MACHINE::default();
    // SAFETY: a pseudo-handle for this process and two live locals. The second is the machine's
    // own processor, also for an emulated program.
    let read = unsafe {
        IsWow64Process2(
            GetCurrentProcess(),
            &raw mut process,
            Some(&raw mut machine),
        )
    };
    Architecture {
        built: std::env::consts::ARCH,
        machine: read.ok().and_then(|()| name(machine.0)),
    }
}

#[cfg(test)]
mod tests {
    use super::{name, Architecture};

    #[test]
    fn a_build_for_another_processor_is_not_native() {
        let cases = [
            ("aarch64", 0xAA64, true),
            ("x86_64", 0x8664, true),
            ("x86_64", 0xAA64, false),
            ("aarch64", 0x8664, false),
            ("x86_64", 0x01C4, false),
        ];
        for (built, machine, is_native) in cases {
            let machine = name(machine);
            let architecture = Architecture { built, machine };
            assert_eq!(architecture.is_native(), is_native, "{architecture:?}");
        }
        assert_eq!(name(0xAA64), Some("aarch64"));
        assert_eq!(name(0x01C4), None, "never guessed");
    }
}
