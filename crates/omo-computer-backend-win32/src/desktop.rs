//! Virtual-desktop placement seam for the Windows backend.
//!
//! The native adapter owns the Win32 `IVirtualDesktopManager` call.  This module keeps the
//! policy decision pure: a successful read is authoritative, while an unavailable or failed
//! read is deliberately `Unknown` rather than guessed from window geometry or focus.

use omo_computer_core::listing::{Placement, WindowInfo};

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

/// Applies the placement read at the Windows listing boundary.
///
/// This is deliberately the only mutation performed by this seam: an unavailable read leaves
/// the listing record at `Unknown` rather than making the window actionable.
pub fn annotate_window(window: &mut WindowInfo, reader: &mut impl PlacementReader, hwnd: u32) {
    window.placement = placement(reader, hwnd);
}

#[cfg(test)]
mod tests {
    use super::{annotate_window, placement, PlacementReadError, PlacementReader};
    use omo_computer_core::listing::{Placement, Rect, WindowIdentity, WindowInfo};
    use omo_computer_core::untrusted::UntrustedText;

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

    fn window() -> WindowInfo {
        WindowInfo {
            id: "7".to_owned(),
            identity: WindowIdentity {
                window_number: None,
                hwnd: Some(7),
                xid: None,
                pid: 1,
                process_start: 1,
            },
            app: "fixture".to_owned(),
            app_key: "fixture".to_owned(),
            title: "fixture".to_owned(),
            bounds: Rect {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
            },
            display: "1".to_owned(),
            focused: false,
            is_on_screen: true,
            space: None,
            placement: Placement::Unknown,
            in_use: false,
            minimized: false,
            elevated: false,
            z: 0,
            observation: UntrustedText,
        }
    }

    #[test]
    fn listing_entry_point_writes_only_verified_placement() {
        let mut current = window();
        annotate_window(&mut current, &mut Scripted(Ok(true)), 7);
        assert_eq!(current.placement, Placement::Current);

        let mut failed = window();
        annotate_window(
            &mut failed,
            &mut Scripted(Err(PlacementReadError::NativeFailure)),
            7,
        );
        assert_eq!(failed.placement, Placement::Unknown);
    }
}

/// The documented Windows virtual-desktop manager.  Construction and reads are explicit; the
/// backend does not create one as a side effect of capability discovery or change any default.
#[cfg(windows)]
pub struct WindowsPlacementReader {
    manager: windows::Win32::UI::Shell::IVirtualDesktopManager,
    // The COM apartment must be uninitialized on the same thread that initialized it.
    _com: ComApartment,
    // Keep the reader on its creating thread; the native manager is an apartment-bound
    // dependency even though the policy seam itself is thread-agnostic.
    _thread_affinity: std::marker::PhantomData<std::rc::Rc<()>>,
}

#[cfg(windows)]
struct ComApartment;

#[cfg(windows)]
impl Drop for ComApartment {
    fn drop(&mut self) {
        // SAFETY: this guard is dropped on the thread that initialized the apartment.
        unsafe { windows::Win32::System::Com::CoUninitialize() };
    }
}

#[cfg(windows)]
impl WindowsPlacementReader {
    /// Creates the manager and owns a balanced MTA COM apartment for the current thread.
    pub fn new() -> windows::core::Result<Self> {
        use windows::Win32::System::Com::{
            CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
        };
        use windows::Win32::UI::Shell::VirtualDesktopManager;
        // SAFETY: COM initialization and object construction are thread-local system calls.
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok()?;
        let manager =
            unsafe { CoCreateInstance(&VirtualDesktopManager, None, CLSCTX_INPROC_SERVER) };
        match manager {
            Ok(manager) => Ok(Self {
                manager,
                _com: ComApartment,
                _thread_affinity: std::marker::PhantomData,
            }),
            Err(error) => {
                // SAFETY: this balances the successful initialization above on this thread.
                unsafe { windows::Win32::System::Com::CoUninitialize() };
                Err(error)
            }
        }
    }
}

#[cfg(windows)]
impl PlacementReader for WindowsPlacementReader {
    fn is_on_current_desktop(&mut self, hwnd: u32) -> Result<bool, PlacementReadError> {
        use windows::Win32::Foundation::HWND;
        let hwnd = isize::try_from(hwnd).map_err(|_| PlacementReadError::InvalidHandle)?;
        // SAFETY: HWND is an opaque value supplied by the native window enumeration.
        unsafe { self.manager.IsWindowOnCurrentVirtualDesktop(HWND(hwnd as *mut _)) }
            .map(|on_current| on_current.as_bool())
            .map_err(|_| PlacementReadError::NativeFailure)
    }
}
