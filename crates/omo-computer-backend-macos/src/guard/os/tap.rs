//! One tap for one [`Duty`]. Its thread owns the port, the run loop and the duty; the session
//! holds a reference to the port only to turn the tap off. Nothing here waits for the thread: a
//! stalled one must not hold up the session, and a tap that is off withholds nothing.

use std::cell::RefCell;
use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::{Arc, PoisonError, RwLock};
use std::thread::JoinHandle;
use std::time::Instant;

use super::ffi;
use crate::ax::os::ffi::{
    kCFRunLoopDefaultMode, CFRetain, CFRunLoopAddSource, CFRunLoopGetCurrent, CFRunLoopRunInMode,
    RUN_LOOP_FINISHED,
};
use crate::capture::os::cf::{CfRef, Owned};
use crate::guard::duty::Duty;
use crate::guard::event::{RawEvent, KEY_DOWN, MASK};
use crate::guard::pulse::Pulse;
use crate::guard::seam::Tap;
use crate::guard::watch::Fate;

/// How macOS is asked for the tap of a duty.
struct Request {
    thread_name: &'static str,
    options: u32,
    events: u64,
}

impl Request {
    const fn of(duty: &Duty) -> Self {
        match duty {
            Duty::Guard(_) => Self {
                thread_name: "omo-computer-guard",
                options: ffi::WITHHOLDING,
                events: MASK,
            },
            Duty::Listen(_) => Self {
                thread_name: "omo-computer-stop",
                options: ffi::LISTENING,
                events: 1 << KEY_DOWN,
            },
        }
    }
}

/// Time between two beats of the thread's [`Pulse`].
const RUN_LOOP_SLICE_S: f64 = 0.1;

/// What the session keeps of the thread's objects.
struct Shared {
    port: Owned,
    run_loop: Owned,
}

// SAFETY: [data race] both are +1 references. The session only asks about and turns off the tap
// and stops the run loop, which CoreFoundation and CoreGraphics allow from any thread.
unsafe impl Send for Shared {}
// SAFETY: [data race] as above: through a shared reference the tap is only asked about.
unsafe impl Sync for Shared {}

pub struct EventTap {
    shared: Shared,
    vitals: Arc<Vitals>,
    thread: JoinHandle<()>,
}

/// What the session and the thread tell each other.
struct Vitals {
    stopping: AtomicBool,
    pulse: Pulse,
    /// Whether the thread has let go of the tap. Invalidating the port frees what macOS keeps for the tap,
    /// also under a call that another thread is in, although the port itself is retained.
    is_gone: RwLock<bool>,
}

impl EventTap {
    /// `None` when macOS refused the tap or its thread did not start.
    pub fn start(duty: Duty) -> Option<Self> {
        let request = Request::of(&duty);
        let (ready, started) = sync_channel(1);
        let vitals = Arc::new(Vitals {
            stopping: AtomicBool::new(false),
            pulse: Pulse::new(Instant::now()),
            is_gone: RwLock::new(false),
        });
        let theirs = Arc::clone(&vitals);
        let thread = std::thread::Builder::new()
            .name(request.thread_name.into())
            .spawn(move || run(duty, &request, &theirs, &ready))
            .ok()?;
        let shared = started.recv().ok()?;
        let tap = Self {
            shared,
            vitals,
            thread,
        };
        tap.is_live().then_some(tap)
    }

    /// `work` on the port while the tap is there. It waits for nothing: the lock is only ever taken while
    /// the thread lets go of the tap.
    fn on_port<T>(&self, work: impl FnOnce(CfRef) -> T) -> Option<T> {
        let is_gone = self.vitals.is_gone.try_read().ok()?;
        (!*is_gone).then(|| work(self.shared.port.get()))
    }
}

impl Tap for EventTap {
    fn is_live(&self) -> bool {
        // SAFETY: [use-after-free] the port is retained by `shared`, and the tap is not gone.
        let is_on =
            |port| unsafe { ffi::CFMachPortIsValid(port) && ffi::CGEventTapIsEnabled(port) };
        !self.thread.is_finished()
            && !self.vitals.pulse.is_stalled(Instant::now())
            && self.on_port(is_on) == Some(true)
    }
}

impl Drop for EventTap {
    fn drop(&mut self) {
        // The tap is off before the thread is told to end, so no input waits for it.
        // SAFETY: [use-after-free] the port is retained by `shared`, and the tap is not gone.
        self.on_port(|port| unsafe { ffi::CGEventTapEnable(port, false) });
        self.vitals.stopping.store(true, Ordering::SeqCst);
        // SAFETY: [use-after-free] the run loop is retained by `shared`.
        unsafe { ffi::CFRunLoopStop(self.shared.run_loop.get()) };
    }
}

/// The thread's port. Invalidated on every way out of the thread, a panic included, which takes
/// the tap away from the window server.
struct Port<'a> {
    port: Owned,
    vitals: &'a Vitals,
}

impl Drop for Port<'_> {
    fn drop(&mut self) {
        let mut is_gone = self
            .vitals
            .is_gone
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        *is_gone = true;
        // SAFETY: [use-after-free] the port is retained by `self`, and no other thread is in a call on it;
        // invalidating is idempotent.
        unsafe { ffi::CFMachPortInvalidate(self.port.get()) };
    }
}

fn retained(value: CfRef) -> Option<Owned> {
    // SAFETY: [use-after-free] `value` is live for this call; the new reference is owned.
    Owned::new(unsafe { CFRetain(value) })
}

/// One tap's life. `ready` gets nothing when no tap came up.
fn run(duty: Duty, request: &Request, vitals: &Vitals, ready: &SyncSender<Shared>) {
    // Input waits for this thread, so it runs ahead of the session's work.
    // SAFETY: [FFI] sets the calling thread's class only.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0)
    };
    let duty = RefCell::new(duty);
    let user_info = ptr::from_ref(&duty).cast_mut().cast::<c_void>();
    // SAFETY: [use-after-free] `user_info` points at `duty`, which outlives the port declared
    // after it; the callback runs only inside this thread's run loop below.
    let port = unsafe {
        ffi::CGEventTapCreate(
            ffi::SESSION_TAP,
            ffi::HEAD_INSERT,
            request.options,
            request.events,
            on_event,
            user_info,
        )
    };
    let Some(port) = Owned::new(port).map(|port| Port { port, vitals }) else {
        return;
    };
    // SAFETY: [FFI] a live port and the default allocator; a +1 source.
    let source = unsafe { ffi::CFMachPortCreateRunLoopSource(ptr::null(), port.port.get(), 0) };
    let Some(source) = Owned::new(source) else {
        return;
    };
    // SAFETY: [FFI] this thread's run loop, a live source and the default mode constant.
    let run_loop = unsafe {
        let run_loop = CFRunLoopGetCurrent();
        CFRunLoopAddSource(run_loop, source.get(), kCFRunLoopDefaultMode);
        run_loop
    };
    let (Some(shared_port), Some(run_loop)) = (retained(port.port.get()), retained(run_loop))
    else {
        return;
    };
    let shared = Shared {
        port: shared_port,
        run_loop,
    };
    vitals.pulse.beat(Instant::now());
    if ready.send(shared).is_err() {
        return;
    }
    while !vitals.stopping.load(Ordering::SeqCst) {
        // SAFETY: [FFI] runs this thread's own run loop in the default mode.
        let ran = unsafe { CFRunLoopRunInMode(kCFRunLoopDefaultMode, RUN_LOOP_SLICE_S, false) };
        // The port became invalid under the run loop: there is no tap left to serve.
        if ran == RUN_LOOP_FINISHED {
            return;
        }
        vitals.pulse.beat(Instant::now());
        // The tap goes on this, its own run-loop thread, so no callback is in flight when it goes.
        if duty.borrow().is_drained(Instant::now()) {
            return;
        }
    }
}

extern "C" fn on_event(
    _proxy: *mut c_void,
    kind: u32,
    event: CfRef,
    user_info: *mut c_void,
) -> CfRef {
    // SAFETY: [use-after-free, aliasing] `user_info` is the `RefCell` of `run`, alive while its run
    // loop runs, and only this thread reaches it.
    let duty = unsafe { &*user_info.cast::<RefCell<Duty>>() };
    let mut raw = RawEvent {
        kind,
        ..RawEvent::default()
    };
    // A notice that the tap is off may carry no event.
    if !event.is_null() {
        // SAFETY: [FFI] a live event for the length of the callback; its fields are only read.
        unsafe {
            raw.keycode = ffi::CGEventGetIntegerValueField(event, ffi::KEYCODE);
            raw.button = ffi::CGEventGetIntegerValueField(event, ffi::MOUSE_BUTTON);
            raw.repeats = ffi::CGEventGetIntegerValueField(event, ffi::KEY_REPEATS) != 0;
            raw.user_data = ffi::CGEventGetIntegerValueField(event, ffi::SOURCE_USER_DATA);
            raw.flags = ffi::CGEventGetFlags(event);
            raw.at = ffi::CGEventGetTimestamp(event);
            raw.is_own = ffi::CGEventGetIntegerValueField(event, ffi::SOURCE_PID)
                == i64::from(std::process::id());
        }
    }
    match duty.borrow_mut().on_event(raw, Instant::now()) {
        Fate::Pass => event,
        Fate::Withhold => ptr::null(),
    }
}
