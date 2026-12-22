//! Building keyboard events and posting them to one process.

use std::ffi::{c_char, c_int, c_uint, c_void};

use crate::capture::os::cf::{CfRef, Owned};
use crate::capture::os::symbols;
use crate::keys::seam::KeyEvent;

/// `kCGEventSourceStateCombinedSessionState`.
const COMBINED_SESSION_STATE: i32 = 0;
/// `kCGEventSourceUserData`.
pub(crate) const USER_DATA_FIELD: u32 = 42;
/// Where a `CGEvent` keeps the pointer to its record (ledger row `auth-offsets`).
const EVENT_RECORD_AT: usize = 24;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceCreate(state: i32) -> CfRef;
    fn CGEventSourceSetLocalEventsSuppressionInterval(source: CfRef, seconds: f64);
    fn CGEventCreateKeyboardEvent(source: CfRef, code: u16, down: bool) -> CfRef;
    fn CGEventSetFlags(event: CfRef, flags: u64);
    fn CGEventSetIntegerValueField(event: CfRef, field: u32, value: i64);
    fn CGEventKeyboardSetUnicodeString(event: CfRef, length: usize, text: *const u16);
}

type PostToPid = unsafe extern "C" fn(i32, CfRef);

pub struct Poster {
    post: PostToPid,
    source: Owned,
    authentication: Option<Authentication>,
}

impl Poster {
    pub fn probe() -> Option<Self> {
        // SAFETY: plain call; +1 source.
        let source = Owned::new(unsafe { CGEventSourceCreate(COMBINED_SESSION_STATE) })?;
        // SAFETY: a live source. The default interval would hold back the user's own typing after
        // each event posted here.
        unsafe { CGEventSourceSetLocalEventsSuppressionInterval(source.get(), 0.0) };
        Some(Self {
            post: symbols::lookup(c"SLEventPostToPid")?,
            source,
            authentication: Authentication::probe(),
        })
    }

    /// Posts `events` in order; `false`, with none posted, when one cannot be built.
    pub fn post(&self, pid: u32, events: &[KeyEvent]) -> bool {
        let Ok(pid) = i32::try_from(pid) else {
            return false;
        };
        let built: Option<Vec<Owned>> = events.iter().map(|event| self.build(event)).collect();
        let Some(built) = built else {
            return false;
        };
        for event in &built {
            if let Some(authentication) = &self.authentication {
                authentication.attach(event, pid);
            }
            // SAFETY: the resolved symbol's signature; the event outlives the synchronous post.
            unsafe { (self.post)(pid, event.get()) };
        }
        true
    }

    pub(crate) fn build(&self, key: &KeyEvent) -> Option<Owned> {
        // SAFETY: a live source; +1 event or null.
        let event = Owned::new(unsafe {
            CGEventCreateKeyboardEvent(self.source.get(), key.code, key.down)
        })?;
        if let Some(character) = key.text {
            let mut units = [0u16; 2];
            let units = character.encode_utf16(&mut units);
            // SAFETY: `units` holds that many UTF-16 units; the event copies them.
            unsafe {
                CGEventKeyboardSetUnicodeString(event.get(), units.len(), units.as_ptr());
            }
        }
        // SAFETY: a live event; both setters write its own fields. The flags are always written,
        // or the event would carry the modifiers the user is holding.
        unsafe {
            CGEventSetFlags(event.get(), key.flags);
            CGEventSetIntegerValueField(event.get(), USER_DATA_FIELD, key.tag.cast_signed());
        }
        Some(event)
    }
}

type GetClass = unsafe extern "C" fn(*const c_char) -> *mut c_void;
type RegisterName = unsafe extern "C" fn(*const c_char) -> *mut c_void;
type GetClassMethod = unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void;
type GetImplementation = unsafe extern "C" fn(*mut c_void) -> Option<Factory>;
type Factory =
    unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void, c_int, c_uint) -> *mut c_void;
type SetMessage = unsafe extern "C" fn(CfRef, *mut c_void);
type PoolPush = unsafe extern "C" fn() -> *mut c_void;
type PoolPop = unsafe extern "C" fn(*mut c_void);

/// The `SLSEventAuthenticationMessage` Chromium and hardened applications want on a key that did
/// not come from the keyboard (macOS 15 and later).
pub(super) struct Authentication {
    class: *mut c_void,
    selector: *mut c_void,
    factory: Factory,
    set_message: SetMessage,
    pool_push: PoolPush,
    pool_pop: PoolPop,
}

// SAFETY: a class and a selector are immutable and live for the process.
unsafe impl Send for Authentication {}

impl Authentication {
    pub(super) fn probe() -> Option<Self> {
        let set_message = symbols::lookup(c"SLEventSetAuthenticationMessage")?;
        let get_class: GetClass = symbols::lookup(c"objc_getClass")?;
        let register: RegisterName = symbols::lookup(c"sel_registerName")?;
        let class_method: GetClassMethod = symbols::lookup(c"class_getClassMethod")?;
        let implementation: GetImplementation = symbols::lookup(c"method_getImplementation")?;
        // SAFETY: runtime lookups with constant names; a missing class or class method is null,
        // and only a present method's implementation is taken.
        let (class, selector, factory) = unsafe {
            let class = get_class(c"SLSEventAuthenticationMessage".as_ptr());
            let selector = register(c"messageWithEventRecord:pid:version:".as_ptr());
            if class.is_null() || selector.is_null() {
                return None;
            }
            let method = class_method(class, selector);
            if method.is_null() {
                return None;
            }
            (class, selector, implementation(method)?)
        };
        Some(Self {
            class,
            selector,
            factory,
            set_message,
            pool_push: symbols::lookup(c"objc_autoreleasePoolPush")?,
            pool_pop: symbols::lookup(c"objc_autoreleasePoolPop")?,
        })
    }

    /// Last before the post: the message covers the record as it is now. `false` when the system
    /// made no message; the event then goes out as an ordinary synthetic key.
    pub(super) fn attach(&self, event: &Owned, pid: i32) -> bool {
        // SAFETY: the measured layout of a live CGEvent, whose record it owns; the factory's
        // signature is its selector's. The autoreleased message lives until the pool is popped,
        // and the event keeps its own reference.
        unsafe {
            let record: *mut c_void =
                std::ptr::read_unaligned(event.get().byte_add(EVENT_RECORD_AT).cast());
            if record.is_null() {
                return false;
            }
            let pool = (self.pool_push)();
            let message = (self.factory)(self.class, self.selector, record, pid, 0);
            if !message.is_null() {
                (self.set_message)(event.get(), message);
            }
            (self.pool_pop)(pool);
            !message.is_null()
        }
    }
}
