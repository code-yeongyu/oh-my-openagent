//! The two low-level hooks on a thread of their own. Windows runs a hook by sending a message to
//! the thread that installed it, so that thread does nothing but wait for messages and beat.

use std::cell::RefCell;
use std::io::Write as _;
use std::sync::atomic::{AtomicPtr, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::core::{w, Result};
use windows::Win32::Foundation::{
    ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, HINSTANCE, LPARAM, LRESULT, WPARAM,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
use windows::Win32::System::Threading::{
    GetCurrentThread, GetCurrentThreadId, SetThreadPriority, THREAD_PRIORITY_HIGHEST,
};
use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, PostThreadMessageW, SetTimer, SetWindowsHookExW,
    UnhookWindowsHookEx, HHOOK, HOOKPROC, KBDLLHOOKSTRUCT, LLKHF_UP, MSG, MSLLHOOKSTRUCT,
    WH_KEYBOARD_LL, WH_MOUSE_LL, WM_QUIT,
};

use super::event::{Held, RawEvent};
use super::judge::{Fate, Judge};
use super::limit::{lost_after, HookTimeout};
use super::seam::{HookServer, Hooks};

const BEAT_MS: u32 = 50;

/// Virtual keys above the mouse buttons.
const KEYS: std::ops::RangeInclusive<u8> = 0x08..=0xFE;

thread_local! {
    /// Hooks run on the thread that installed them.
    static JUDGE: RefCell<Option<Judge>> = const { RefCell::new(None) };
}

/// Answers for one event. Nothing in here waits, and a thread without a judge withholds nothing.
fn withholds(event: RawEvent) -> bool {
    JUDGE.with(|judge| {
        judge.try_borrow_mut().is_ok_and(|mut judge| {
            judge
                .as_mut()
                .is_some_and(|judge| judge.on_event(event, Instant::now()) == Fate::Withhold)
        })
    })
}

unsafe extern "system" fn keyboard(code: i32, message: WPARAM, event: LPARAM) -> LRESULT {
    if code >= 0 {
        // SAFETY: a non-negative code promises a live KBDLLHOOKSTRUCT for this call.
        let key = unsafe {
            &*std::ptr::with_exposed_provenance::<KBDLLHOOKSTRUCT>(event.0.cast_unsigned())
        };
        if withholds(RawEvent::Key {
            code: key.vkCode,
            up: key.flags.contains(LLKHF_UP),
            tag: key.dwExtraInfo as u64,
        }) {
            return LRESULT(1);
        }
    }
    // SAFETY: passes the call on unchanged.
    unsafe { CallNextHookEx(None, code, message, event) }
}

unsafe extern "system" fn mouse(code: i32, message: WPARAM, event: LPARAM) -> LRESULT {
    if code >= 0 {
        // SAFETY: a non-negative code promises a live MSLLHOOKSTRUCT for this call.
        let pointer = unsafe {
            &*std::ptr::with_exposed_provenance::<MSLLHOOKSTRUCT>(event.0.cast_unsigned())
        };
        if withholds(RawEvent::Mouse {
            message: u32::try_from(message.0).unwrap_or_default(),
            data: pointer.mouseData,
            tag: pointer.dwExtraInfo as u64,
        }) {
            return LRESULT(1);
        }
    }
    // SAFETY: passes the call on unchanged.
    unsafe { CallNextHookEx(None, code, message, event) }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Keyboard,
    Mouse,
}

impl Kind {
    fn install(self, module: HINSTANCE) -> Result<HHOOK> {
        let (id, procedure): (_, HOOKPROC) = match self {
            Self::Keyboard => (WH_KEYBOARD_LL, Some(keyboard)),
            Self::Mouse => (WH_MOUSE_LL, Some(mouse)),
        };
        // SAFETY: a static procedure of the hook signature; thread 0 is the documented scope of
        // the low-level hooks.
        unsafe { SetWindowsHookExW(id, procedure, Some(module), 0) }
    }
}

/// The hooks that are in. Whoever takes a handle out unhooks it, so each is unhooked once.
#[derive(Default)]
struct Installed([AtomicPtr<std::ffi::c_void>; 2]);

impl Installed {
    fn install(&self, kinds: &[Kind]) -> Result<()> {
        // SAFETY: no name reads this program's own handle.
        let module = unsafe { GetModuleHandleW(None) }?.into();
        for (slot, kind) in self.0.iter().zip(kinds) {
            slot.store(kind.install(module)?.0, Ordering::SeqCst);
        }
        Ok(())
    }

    fn remove(&self) {
        for slot in &self.0 {
            let hook = slot.swap(std::ptr::null_mut(), Ordering::SeqCst);
            if hook.is_null() {
                continue;
            }
            // SAFETY: a handle SetWindowsHookExW gave, taken out of its slot by this call alone.
            if let Err(error) = unsafe { UnhookWindowsHookEx(HHOOK(hook)) } {
                // Windows also takes it out when the hooks' thread ends. eprintln! would panic
                // once a dead host has taken stderr with it, cutting the remaining hooks short.
                let _ = writeln!(
                    std::io::stderr(),
                    "omo-computer: a lease input hook was not removed: {error}"
                );
            }
        }
    }
}

/// Runs on the hooks' thread until it is told to quit or nobody watches its beat.
fn serve(beats: &Sender<Instant>) {
    let mut message = MSG::default();
    loop {
        let now = Instant::now();
        JUDGE.with_borrow_mut(|judge| {
            if let Some(judge) = judge {
                judge.wakes(now);
            }
        });
        if beats.send(now).is_err() {
            return;
        }
        // Hooks run inside this call; it returns for the timer.
        // SAFETY: `message` is a live local.
        if unsafe { GetMessageW(&raw mut message, None, 0, 0) }.0 <= 0 {
            return;
        }
    }
}

/// Installs the hooks from the thread that will serve them.
fn begin(installed: &Installed, kinds: &[Kind], mut judge: Judge) -> Result<()> {
    // SAFETY: changes this thread only.
    unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST) }?;
    installed.install(kinds)?;
    // Read with the hooks in and unanswered: nothing goes down or up in between.
    judge.hold(
        KEYS.filter(|key| is_down(*key))
            .map(|key| Held::Key(key.into())),
    );
    JUDGE.set(Some(judge));
    // SAFETY: a timer of this thread, which ends with it.
    if unsafe { SetTimer(None, 0, BEAT_MS, None) } == 0 {
        return Err(windows::core::Error::from_thread());
    }
    Ok(())
}

fn is_down(key: u8) -> bool {
    // SAFETY: reads one key's state.
    let state = unsafe { GetAsyncKeyState(key.into()) };
    state < 0
}

/// Starts the thread and returns once every hook in `kinds` is in.
fn start(kinds: &'static [Kind], judge: Judge, beats: Sender<Instant>) -> Option<HookThread> {
    let installed = Arc::new(Installed::default());
    let (ready, started) = channel();
    let slots = Arc::clone(&installed);
    let worker = std::thread::Builder::new()
        .name("omo-computer-guard".into())
        .spawn(move || {
            let begun = begin(&slots, kinds, judge);
            // SAFETY: reads this thread's id.
            let id = begun.is_ok().then(|| unsafe { GetCurrentThreadId() });
            if ready.send(id).is_ok() && id.is_some() {
                serve(&beats);
            }
            slots.remove();
        })
        .ok()?;
    let id = started.recv().ok().flatten()?;
    Some(HookThread {
        installed,
        id,
        worker,
    })
}

pub struct HookThread {
    installed: Arc<Installed>,
    id: u32,
    /// Open for as long as `id` is used: Windows gives a thread's id away once nobody holds it.
    worker: JoinHandle<()>,
}

impl Hooks for HookThread {
    fn remove(&self) {
        self.installed.remove();
        if !self.worker.is_finished() {
            // SAFETY: a message by value. It fails when the thread ended just now.
            let _ = unsafe { PostThreadMessageW(self.id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        }
    }
}

/// Read for every lease: the user can change it while the engine runs.
fn hook_timeout() -> HookTimeout {
    let mut timeout_ms = 0_u32;
    let mut size = u32::try_from(size_of::<u32>()).unwrap_or_default();
    // SAFETY: `timeout_ms` is a live local of `size` bytes, and only a DWORD is written to it.
    let read = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!(r"Control Panel\Desktop"),
            w!("LowLevelHooksTimeout"),
            RRF_RT_REG_DWORD,
            None,
            Some((&raw mut timeout_ms).cast()),
            Some(&raw mut size),
        )
    };
    match read {
        ERROR_SUCCESS => HookTimeout::Ms(timeout_ms),
        ERROR_FILE_NOT_FOUND => HookTimeout::Default,
        _ => HookTimeout::Unreadable,
    }
}

/// The hooks of this desktop.
#[derive(Debug, Default)]
pub struct DesktopHooks;

impl HookServer for DesktopHooks {
    type Hooks = HookThread;

    fn lost_after(&self) -> Option<Duration> {
        lost_after(hook_timeout(), BEAT_MS)
    }

    fn now(&self) -> Instant {
        Instant::now()
    }

    fn install(&mut self, judge: Judge, beats: Sender<Instant>) -> Option<HookThread> {
        start(&[Kind::Keyboard, Kind::Mouse], judge, beats)
    }
}

#[cfg(test)]
mod live_tests;
