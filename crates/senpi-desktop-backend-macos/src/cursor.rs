//! Cursor primitives and the lock-screen probe.

use core_graphics::display::CGDisplay;
use core_graphics::event::{CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton};
use core_graphics::event_source::CGEventSource;
use core_graphics::geometry::CGPoint;
use objc2_core_foundation::{CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_core_graphics::CGSessionCopyCurrentDictionary;
use senpi_desktop_core::error::{CoreResult, DesktopError};
use senpi_desktop_core::types::DesktopPoint;

/// The current global cursor position, read from a fresh `CGEventCreate`.
pub(crate) fn position(source: &CGEventSource) -> CoreResult<Option<DesktopPoint>> {
    let event = crate::input::probe_event(source)?;
    let location = event.location();
    Ok(Some(DesktopPoint {
        x: location.x,
        y: location.y,
    }))
}

/// Moves the cursor to a global logical point without clicking: the hardware
/// warp plus re-association, then one moved event so apps see the hover at the
/// new point (a bare warp leaves stale hover state behind).
pub(crate) fn warp(source: &CGEventSource, point: DesktopPoint) -> CoreResult<()> {
    let target = CGPoint::new(
        f64::from(finite(point.x, "x coordinate")?),
        f64::from(finite(point.y, "y coordinate")?),
    );
    CGDisplay::warp_mouse_cursor_position(target)
        .map_err(|error| DesktopError::input_failed(format!("cursor warp failed ({error:?})")))?;
    CGDisplay::associate_mouse_and_mouse_cursor_position(true)
        .map_err(|error| DesktopError::input_failed(format!("cursor re-association failed ({error:?})")))?;
    let event = crate::input::mouse_event(source, CGEventType::MouseMoved, target, CGMouseButton::Left)?;
    event.set_flags(CGEventFlags::CGEventFlagNull);
    event.post(CGEventTapLocation::HID);
    Ok(())
}

/// Whether the interactive session sits behind the lock screen.
pub(crate) fn screen_locked() -> CoreResult<bool> {
    let session = CGSessionCopyCurrentDictionary().map(|dictionary| {
        // SAFETY: CGSession returns a dictionary of Core Foundation objects.
        unsafe { CFRetained::cast_unchecked::<CFDictionary<CFType, CFType>>(dictionary) }
    });
    session_locked(session.as_deref())
}

fn session_locked(session: Option<&CFDictionary<CFType, CFType>>) -> CoreResult<bool> {
    let session = session.ok_or_else(|| DesktopError::internal("macOS session dictionary is unavailable"))?;
    let key = CFString::from_str("CGSSessionScreenIsLocked");
    // Only an available dictionary can establish that the lock marker is absent.
    let Some(value) = session.get(&key) else {
        return Ok(false);
    };
    if let Some(locked) = value.downcast_ref::<CFBoolean>() {
        return Ok(locked.as_bool());
    }
    if let Some(number) = value.downcast_ref::<CFNumber>() {
        // `CFNumberGetValue` truncates floats, so 0.5 would read as 0 (unlocked);
        // a float marker is never a valid binary lock value.
        if number.is_float_type() {
            return Err(DesktopError::internal("macOS session lock marker is invalid"));
        }
        return match number.as_i64() {
            Some(1) => Ok(true),
            Some(0) => Ok(false),
            _ => Err(DesktopError::internal("macOS session lock marker is invalid")),
        };
    }
    Err(DesktopError::internal("macOS session lock marker is invalid"))
}

fn finite(value: f64, name: &str) -> CoreResult<i32> {
    if !value.is_finite() || value < f64::from(i32::MIN) || value > f64::from(i32::MAX) {
        return Err(DesktopError::input_failed(format!(
            "{name} {value} is outside the macOS input range"
        )));
    }
    Ok(value.round() as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_session_is_not_a_missing_lock_marker() {
        assert!(session_locked(None).is_err());
        let session = CFDictionary::from_slices(&[], &[]);
        assert!(matches!(session_locked(Some(&session)), Ok(false)));
    }

    #[test]
    fn lock_marker_rejects_non_binary_values() {
        let key = CFString::from_str("CGSSessionScreenIsLocked");
        let read = |value: &CFType| {
            let session = CFDictionary::<CFType, CFType>::from_slices(&[&key], &[value]);
            session_locked(Some(&session))
        };
        assert!(matches!(read(CFBoolean::new(true)), Ok(true)));
        assert!(matches!(read(CFBoolean::new(false)), Ok(false)));
        assert!(matches!(read(&CFNumber::new_i32(1)), Ok(true)));
        assert!(matches!(read(&CFNumber::new_i32(0)), Ok(false)));
        assert!(read(&CFNumber::new_i32(2)).is_err());
        assert!(read(&CFNumber::new_f64(1.0)).is_err());
        assert!(read(&CFNumber::new_f64(0.5)).is_err());
        assert!(read(&CFNumber::new_f64(0.0)).is_err());
        assert!(read(&CFString::from_str("false")).is_err());
    }
}
