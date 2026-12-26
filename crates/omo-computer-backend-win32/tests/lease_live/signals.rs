//! The eight things a lease may disturb, read from the desktop itself and not through the lease.

use std::sync::atomic::{AtomicU32, Ordering};

use serde_json::{Map, Value};
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{ERROR_SUCCESS, HANDLE, HWND};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardSequenceNumber, OpenClipboard,
};
use windows::Win32::System::Power::{
    PowerSettingRegisterNotification, PowerSettingUnregisterNotification,
    DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, HPOWERNOTIFY, POWERBROADCAST_SETTING,
};
use windows::Win32::System::SystemServices::GUID_CONSOLE_DISPLAY_STATE;
use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowExW, GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId,
    IsWindowVisible, DEVICE_NOTIFY_CALLBACK, GUITHREADINFO,
};

use crate::desktop::{pointer, until};

/// The signals under the names the conformance report gives them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Signals([(&'static str, String); 8]);

impl Signals {
    /// `space` says which of the probe's windows are on the current virtual desktop.
    pub fn read(space: String) -> Self {
        // SAFETY: reads one handle.
        let front = unsafe { GetForegroundWindow() };
        let mut process = 0;
        // SAFETY: `process` is a live local; Win32 validates the handle.
        let thread = unsafe { GetWindowThreadProcessId(front, Some(&raw mut process)) };
        let mut focus = GUITHREADINFO {
            cbSize: u32::try_from(size_of::<GUITHREADINFO>()).expect("a record size"),
            ..Default::default()
        };
        // SAFETY: `focus` is a live record that states its size.
        let focused = unsafe { GetGUIThreadInfo(thread, &raw mut focus) };
        let clipboard = clipboard();
        assert_ne!(clipboard, 0, "UNMEASURED: the clipboard cannot be read");
        // SAFETY: reads one key's state by value.
        let is_down = |key: &i32| unsafe { GetAsyncKeyState(*key) } < 0;
        let held: Vec<i32> = (1..255).filter(is_down).collect();
        Self([
            (
                "key_focus",
                format!("{:?}", focused.map(|()| focus.hwndFocus)),
            ),
            ("window_raised", format!("{:?}", shown(PCWSTR::null()))),
            ("typing", format!("held={held:?}")),
            ("pointer", format!("{:?}", pointer())),
            ("clipboard", clipboard.to_string()),
            ("space", space),
            ("dialog", format!("{:?}", shown(w!("#32770")))),
            ("activation", process.to_string()),
        ])
    }

    pub fn json(&self) -> Value {
        let named = |(name, value): &(&str, String)| ((*name).to_owned(), value.clone().into());
        Value::Object(self.0.iter().map(named).collect::<Map<_, _>>())
    }

    /// A journal in which nobody watched: no recorder reads Windows yet.
    pub fn unwatched(&self) -> Value {
        let unread = serde_json::json!({"signal": "not_observed", "firstAt": null, "count": 0});
        let named = |(name, _): &(&str, String)| ((*name).to_owned(), unread.clone());
        Value::Object(self.0.iter().map(named).collect::<Map<_, _>>())
    }
}

/// The number Windows raises whenever the clipboard changes or is emptied.
fn clipboard() -> u32 {
    // SAFETY: reads one number.
    unsafe { GetClipboardSequenceNumber() }
}

/// Empties the clipboard and requires its number to move. Windows documents 0 as "no access to the
/// clipboard" and does not say what a clipboard nobody used yet reads. This tells them apart: only a
/// number seen to move can show that a lease left the clipboard alone.
pub fn require_a_readable_clipboard() {
    let before = clipboard();
    // SAFETY: opens it for this thread; closed below.
    until("the clipboard opened", || {
        unsafe { OpenClipboard(None) }.is_ok()
    });
    // SAFETY: this thread has the clipboard open, and closes it once.
    let (emptied, closed) = unsafe { (EmptyClipboard(), CloseClipboard()) };
    let after = clipboard();
    println!("LEG lease-cells clipboard before={before} emptied={emptied:?} after={after}");
    closed.expect("the clipboard closes");
    assert!(
        after != 0 && after != before,
        "UNMEASURED: a change of the clipboard cannot be seen"
    );
}

/// The windows of `class`, or of any, that are on the screen, top to bottom.
fn shown(class: PCWSTR) -> Vec<usize> {
    let mut shown = Vec::new();
    let mut last: Option<HWND> = None;
    // SAFETY: walks the top-level windows; Win32 validates the previous handle.
    while let Ok(next) = unsafe { FindWindowExW(None, last, class, None) } {
        let mut cloaked = 0_u32;
        // SAFETY: `cloaked` is a live local of the stated size; Win32 validates the handle.
        let is_shown = unsafe {
            IsWindowVisible(next).as_bool()
                && DwmGetWindowAttribute(next, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4).is_ok()
        };
        if is_shown && cloaked == 0 {
            shown.push(next.0.addr());
        }
        last = Some(next);
    }
    shown
}

const UNTOLD: u32 = u32::MAX;
static DISPLAY: AtomicU32 = AtomicU32::new(UNTOLD);

unsafe extern "system" fn told(
    _: *const core::ffi::c_void,
    _: u32,
    setting: *const core::ffi::c_void,
) -> u32 {
    // SAFETY: a power setting change comes with a live POWERBROADCAST_SETTING.
    let state = unsafe { (*setting.cast::<POWERBROADCAST_SETTING>()).Data[0] };
    DISPLAY.store(u32::from(state), Ordering::SeqCst);
    ERROR_SUCCESS.0
}

/// Whether the console's display is on or dimmed. Windows tells the state to whoever subscribes.
pub fn is_display_on() -> bool {
    DISPLAY.store(UNTOLD, Ordering::SeqCst);
    let mut subscriber = DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
        Callback: Some(told),
        Context: std::ptr::null_mut(),
    };
    let mut subscription = std::ptr::null_mut();
    // SAFETY: `subscriber` and `subscription` outlive the subscription, which ends below.
    let subscribed = unsafe {
        PowerSettingRegisterNotification(
            &GUID_CONSOLE_DISPLAY_STATE,
            DEVICE_NOTIFY_CALLBACK,
            HANDLE((&raw mut subscriber).cast()),
            &raw mut subscription,
        )
    };
    assert_eq!(subscribed, ERROR_SUCCESS, "UNMEASURED: the display state");
    until("the display state was told", || {
        DISPLAY.load(Ordering::SeqCst) != UNTOLD
    });
    // SAFETY: the subscription made above, used for the last time.
    let ended = unsafe { PowerSettingUnregisterNotification(HPOWERNOTIFY(subscription as _)) };
    assert_eq!(ended, ERROR_SUCCESS, "the subscription ends");
    DISPLAY.load(Ordering::SeqCst) != 0
}
