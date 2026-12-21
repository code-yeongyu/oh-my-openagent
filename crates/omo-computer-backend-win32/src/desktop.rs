//! Virtual-desktop placement seam for the Windows backend.
//!
//! The native adapter owns the Win32 `IVirtualDesktopManager` call.  This module keeps the
//! policy decision pure: a successful read is authoritative, while an unavailable or failed
//! read is deliberately `Unknown` rather than guessed from window geometry or focus.

use omo_computer_core::listing::Placement;

/// The narrow read needed to classify one HWND relative to the current virtual desktop.
pub trait PlacementReader {
    /// Returns whether `hwnd` is on the current virtual desktop.
    ///
    /// `Err` covers both unsupported hosts and a failed native read.  Callers must not turn an
    /// error into `Current` or `Other` because that would make an unobserved placement actionable.
    fn is_on_current_desktop(&mut self, hwnd: u32) -> Result<bool, PlacementReadError>;
}

/// Reasons a placement read cannot establish a desktop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlacementReadError {
    Unsupported,
    NativeFailure,
    InvalidHandle,
}

/// Classify one window using only the native placement read.
#[must_use]
pub fn placement(reader: &mut impl PlacementReader, hwnd: u32) -> Placement {
    match reader.is_on_current_desktop(hwnd) {
        Ok(true) => Placement::Current,
        Ok(false) => Placement::Other,
        Err(_) => Placement::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::{placement, PlacementReadError, PlacementReader};
    use omo_computer_core::listing::Placement;

    struct Scripted(Result<bool, PlacementReadError>);

    impl PlacementReader for Scripted {
        fn is_on_current_desktop(&mut self, _hwnd: u32) -> Result<bool, PlacementReadError> {
            self.0
        }
    }

    #[test]
    fn current_read_is_current() {
        assert_eq!(placement(&mut Scripted(Ok(true)), 7), Placement::Current);
    }

    #[test]
    fn other_read_is_other() {
        assert_eq!(placement(&mut Scripted(Ok(false)), 7), Placement::Other);
    }

    #[test]
    fn failed_read_is_unknown_and_never_guessed() {
        assert_eq!(
            placement(&mut Scripted(Err(PlacementReadError::NativeFailure)), 7),
            Placement::Unknown
        );
    }

    #[test]
    fn unsupported_read_is_unknown_and_never_guessed() {
        assert_eq!(
            placement(&mut Scripted(Err(PlacementReadError::Unsupported)), 7),
            Placement::Unknown
        );
    }
}

/// The documented Windows virtual-desktop manager.  Construction and reads are explicit; the
/// backend does not create one as a side effect of capability discovery or change any default.
#[cfg(windows)]
pub struct WindowsPlacementReader {
    manager: windows::Win32::UI::Shell::IVirtualDesktopManager,
}

#[cfg(windows)]
impl WindowsPlacementReader {
    /// Creates the COM manager in the caller's already-initialized COM apartment.
    ///
    /// # Safety
    /// The caller must have initialized COM for the current thread before calling this method.
    pub unsafe fn new() -> windows::core::Result<Self> {
        use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
        use windows::Win32::UI::Shell::{IVirtualDesktopManager, VirtualDesktopManager};
        // SAFETY: the caller supplies the COM-apartment precondition documented above.
        let manager =
            unsafe { CoCreateInstance(&VirtualDesktopManager, None, CLSCTX_INPROC_SERVER) }?;
        Ok(Self { manager })
    }
}

#[cfg(windows)]
impl PlacementReader for WindowsPlacementReader {
    fn is_on_current_desktop(&mut self, hwnd: u32) -> Result<bool, PlacementReadError> {
        use windows::Win32::Foundation::HWND;
        let hwnd = isize::try_from(hwnd).map_err(|_| PlacementReadError::InvalidHandle)?;
        // SAFETY: HWND is an opaque value supplied by the native window enumeration.
        unsafe { self.manager.IsWindowOnCurrentVirtualDesktop(HWND(hwnd)) }
            .map(|on_current| on_current.as_bool())
            .map_err(|_| PlacementReadError::NativeFailure)
    }
}
