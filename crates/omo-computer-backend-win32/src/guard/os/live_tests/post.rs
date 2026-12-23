//! Real input, posted only while the system says this login session is at the console.

use windows::core::PWSTR;
use windows::Win32::System::RemoteDesktop::{
    ProcessIdToSessionId, WTSActive, WTSFreeMemory, WTSGetActiveConsoleSessionId,
    WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW, WTS_SESSIONSTATE_UNLOCK,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_WHEEL, MOUSEINPUT,
    MOUSE_EVENT_FLAGS, VIRTUAL_KEY,
};

use crate::guard::tests::console::{may_post, LoginSession};

const NO_SESSION: u32 = u32::MAX;

fn login_session() -> Option<LoginSession> {
    let mut own = 0;
    // SAFETY: `own` is a live local.
    unsafe { ProcessIdToSessionId(std::process::id(), &raw mut own) }.ok()?;
    // SAFETY: reads one number.
    let at_console = unsafe { WTSGetActiveConsoleSessionId() };
    let mut buffer = PWSTR::null();
    let mut bytes = 0;
    // SAFETY: both out-pointers are live locals; the buffer is freed below.
    unsafe {
        WTSQuerySessionInformationW(None, own, WTSSessionInfoEx, &raw mut buffer, &raw mut bytes)
    }
    .ok()?;
    let is_whole = usize::try_from(bytes).is_ok_and(|bytes| bytes >= size_of::<WTSINFOEXW>());
    let info = (is_whole && !buffer.is_null())
        // SAFETY: the call succeeded and gave at least one whole record.
        .then(|| unsafe { buffer.0.cast::<WTSINFOEXW>().read_unaligned() });
    // SAFETY: the buffer the call above allocated.
    unsafe { WTSFreeMemory(buffer.0.cast()) };
    let info = info.filter(|info| info.Level == 1)?;
    // SAFETY: level 1 is the only member this union has.
    let state = unsafe { info.Data.WTSInfoExLevel1 };
    Some(LoginSession {
        own,
        at_console: (at_console != NO_SESSION).then_some(at_console),
        is_active: state.SessionState == WTSActive,
        is_unlocked: u32::try_from(state.SessionFlags) == Ok(WTS_SESSIONSTATE_UNLOCK),
    })
}

/// Posts `inputs`, asking the system first every time.
pub fn post(inputs: &[INPUT]) -> Result<(), String> {
    if std::env::var("RUNNER_ENVIRONMENT").as_deref() != Ok("github-hosted") {
        return Err("not a disposable hosted desktop".to_owned());
    }
    may_post(login_session())?;
    let size = i32::try_from(size_of::<INPUT>()).map_err(|error| error.to_string())?;
    // SAFETY: a live slice of whole records of the stated size.
    let taken = unsafe { SendInput(inputs, size) };
    if usize::try_from(taken) == Ok(inputs.len()) {
        Ok(())
    } else {
        Err(format!("Windows took {taken} of {}", inputs.len()))
    }
}

pub fn key(code: u16, up: bool, tag: usize) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(code),
                dwFlags: if up {
                    KEYEVENTF_KEYUP
                } else {
                    Default::default()
                },
                dwExtraInfo: tag,
                ..Default::default()
            },
        },
    }
}

const fn pointer(mi: MOUSEINPUT) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 { mi },
    }
}

pub fn motion(x: i32, y: i32, tag: usize) -> INPUT {
    pointer(MOUSEINPUT {
        dx: x,
        dy: y,
        dwFlags: MOUSEEVENTF_MOVE,
        dwExtraInfo: tag,
        ..Default::default()
    })
}

pub fn click(tag: usize) -> [INPUT; 2] {
    let button = |flags: MOUSE_EVENT_FLAGS| {
        pointer(MOUSEINPUT {
            dwFlags: flags,
            dwExtraInfo: tag,
            ..Default::default()
        })
    };
    [button(MOUSEEVENTF_LEFTDOWN), button(MOUSEEVENTF_LEFTUP)]
}

/// One notch away from the user.
pub fn wheel(tag: usize) -> INPUT {
    pointer(MOUSEINPUT {
        mouseData: 120,
        dwFlags: MOUSEEVENTF_WHEEL,
        dwExtraInfo: tag,
        ..Default::default()
    })
}
