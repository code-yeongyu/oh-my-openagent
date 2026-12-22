//! One monitor's border mark: its geometry, and the properties it must read back with before
//! anyone may see it.

/// `WDA_EXCLUDEFROMCAPTURE`: monitor captures compose the desktop without the window.
pub const EXCLUDED_FROM_CAPTURE: u32 = 0x11;

/// `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW`:
/// clicks reach the window below, the focus stays where it is, and the mark is on top and out of
/// the taskbar.
pub const INERT: u32 = 0x0008_0000 | 0x0000_0020 | 0x0800_0000 | 0x0000_0008 | 0x0000_0080;

/// The border's thickness at 96 DPI.
const THICKNESS: i32 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Colour {
    pub red: u8,
    pub green: u8,
    pub blue: u8,
}

/// A monitor in physical pixels of the virtual desktop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Monitor {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
    pub dpi: i32,
}

impl Monitor {
    /// The border's thickness in this monitor's physical pixels.
    #[must_use]
    pub const fn border(&self) -> i32 {
        let scaled = THICKNESS * self.dpi / 96;
        if scaled < THICKNESS {
            THICKNESS
        } else {
            scaled
        }
    }
}

/// What the OS reports about a mark.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Facts {
    /// `None` when the affinity could not be read.
    pub affinity: Option<u32>,
    pub ex_style: u32,
    pub visible: bool,
}

/// Why the surface is not up, or did not go away.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    /// The window thread could not start, or ended before it answered.
    Thread,
    /// The window class, the message queue or the DPI context could not be set up.
    Open,
    /// The monitors could not be read.
    Monitors,
    NoMonitor,
    Create,
    /// The capture exclusion was refused, or reads back as something else.
    Captured {
        affinity: Option<u32>,
    },
    /// These required window styles are missing.
    NotInert {
        missing: u32,
    },
    NotVisible,
    /// The monitors kept changing while the marks were placed.
    Unsettled,
    /// The window thread did not answer in time.
    Timeout,
}

/// Whether a mark may be seen: it is out of captures and out of the user's way.
///
/// # Errors
/// `NotInert` or `Captured` with what was read.
pub const fn prove(facts: Facts) -> Result<(), Fault> {
    let missing = INERT & !facts.ex_style;
    if missing != 0 {
        return Err(Fault::NotInert { missing });
    }
    match facts.affinity {
        Some(EXCLUDED_FROM_CAPTURE) => Ok(()),
        affinity => Err(Fault::Captured { affinity }),
    }
}
