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
/// The handle comes from the window's own identity; a window without a representable HWND stays
/// `Unknown`. This is deliberately the only mutation performed by this seam: an unavailable read
/// leaves the listing record at `Unknown` rather than making the window actionable.
pub fn annotate_window(window: &mut WindowInfo, reader: &mut impl PlacementReader) {
    let hwnd = window
        .identity
        .hwnd
        .and_then(|hwnd| u32::try_from(hwnd).ok());
    window.placement = match hwnd {
        Some(hwnd) => placement(reader, hwnd),
        None => Placement::Unknown,
    };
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
        annotate_window(&mut current, &mut Scripted(Ok(true)));
        assert_eq!(current.placement, Placement::Current);

        let mut failed = window();
        annotate_window(
            &mut failed,
            &mut Scripted(Err(PlacementReadError::NativeFailure)),
        );
        assert_eq!(failed.placement, Placement::Unknown);

        let mut no_handle = window();
        no_handle.identity.hwnd = None;
        annotate_window(&mut no_handle, &mut Scripted(Ok(true)));
        assert_eq!(no_handle.placement, Placement::Unknown);

        let mut oversized_handle = window();
        oversized_handle.identity.hwnd = Some(u64::from(u32::MAX) + 1);
        annotate_window(&mut oversized_handle, &mut Scripted(Ok(true)));
        assert_eq!(oversized_handle.placement, Placement::Unknown);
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
impl WindowsPlacementReader {
    /// The id of the desktop `hwnd` belongs to; `None` for a window of no single desktop.
    pub(crate) fn desktop_id(&self, hwnd: u32) -> Option<String> {
        use windows::core::GUID;
        /// What the shell answers for a pinned app and for a pinned window.
        const PINNED: [GUID; 2] = [
            GUID::from_u128(0xBB64D5B7_4DE3_4AB2_A87C_DB7601AEA7DC),
            GUID::from_u128(0xC2DDEA68_66F2_4CF9_8264_1BFD00FBBBAC),
        ];
        let native = validated_hwnd(hwnd).ok()?;
        // SAFETY: `native` was validated as a live window immediately above.
        let id = unsafe { self.manager.GetWindowDesktopId(native) }.ok()?;
        (id != GUID::zeroed() && !PINNED.contains(&id)).then(|| format!("{id:?}"))
    }
}

#[cfg(windows)]
fn validated_hwnd(hwnd: u32) -> Result<windows::Win32::Foundation::HWND, PlacementReadError> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::IsWindow;

    let raw = usize::try_from(hwnd).map_err(|_| PlacementReadError::InvalidHandle)?;
    let native = HWND(std::ptr::with_exposed_provenance_mut::<c_void>(raw));
    // Fail closed before crossing the COM boundary. `IsWindow` rejects zero, pseudo handles and
    // values that are not valid windows at this instant, without hardcoding a fixture. It does
    // not prove object identity for a recycled numeric HWND and cannot remove the check/use
    // TOCTOU window. The surrounding UIA owner read records pid/process_start separately, but
    // that process-generation identity does not make this HWND validation race-free.
    if !unsafe { IsWindow(Some(native)) }.as_bool() {
        return Err(PlacementReadError::InvalidHandle);
    }
    Ok(native)
}

#[cfg(windows)]
impl PlacementReader for WindowsPlacementReader {
    fn is_on_current_desktop(&mut self, hwnd: u32) -> Result<bool, PlacementReadError> {
        let native = validated_hwnd(hwnd)?;
        // SAFETY: `native` was validated as a live window immediately above.
        unsafe { self.manager.IsWindowOnCurrentVirtualDesktop(native) }
            .map(|on_current| on_current.as_bool())
            .map_err(|_| PlacementReadError::NativeFailure)
    }
}

#[cfg(all(test, windows))]
mod windows_handle_tests {
    use super::{validated_hwnd, PlacementReadError};

    #[test]
    fn invalid_and_null_hwnds_are_rejected_before_com() {
        assert_eq!(validated_hwnd(0), Err(PlacementReadError::InvalidHandle));
        assert_eq!(
            validated_hwnd(u32::MAX),
            Err(PlacementReadError::InvalidHandle)
        );
    }
}
