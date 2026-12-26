//! The private remote-token pair (`_AXUIElementRemoteTokenCreate` /
//! `_AXUIElementCreateWithRemoteToken`, ledger row `ax-remote-token`) and
//! `_AXUIElementGetWindow`, without which a token cannot be matched to a window: resolved per
//! symbol at session open; without them refs resolve through the retained element.

use omo_computer_core::ax::Slice;

use super::ffi;
use super::observer::GetWindow;
use super::server::{seconds, Server};
use crate::ax::seam::{Element, RemoteToken};
use crate::capture::os::cf::{self, cf_string, CfRef, Owned};
use crate::capture::os::symbols;

type Create = unsafe extern "C" fn(CfRef) -> CfRef;
type Resolve = unsafe extern "C" fn(CfRef) -> CfRef;

/// All three symbols, or none.
pub struct TokenSymbols {
    create: Create,
    resolve: Resolve,
    window: GetWindow,
}

impl TokenSymbols {
    pub fn probe() -> Option<Self> {
        Some(Self {
            create: symbols::lookup(c"_AXUIElementRemoteTokenCreate")?,
            resolve: symbols::lookup(c"_AXUIElementCreateWithRemoteToken")?,
            window: symbols::lookup(c"_AXUIElementGetWindow")?,
        })
    }

    /// The element `token` names; its reads wait at most `slice_ms`.
    fn element(&self, token: &[u8], slice_ms: u64) -> Option<Owned> {
        let element = self.named(token)?;
        // SAFETY: a live AXUIElement; bounds each IPC made on it.
        unsafe { ffi::AXUIElementSetMessagingTimeout(element.get(), seconds(slice_ms)) };
        Some(element)
    }

    fn named(&self, token: &[u8]) -> Option<Owned> {
        let length = isize::try_from(token.len()).ok()?;
        // SAFETY: `token` holds `length` bytes; +1 CFData.
        let data =
            Owned::new(unsafe { ffi::CFDataCreate(std::ptr::null(), token.as_ptr(), length) })?;
        // SAFETY: the probed symbol's signature; a +1 AXUIElement or null.
        Owned::new(unsafe { (self.resolve)(data.get()) })
    }
}

/// A read's value on success, `None` when the element has none, `Hung` past its slice.
fn answered<T>(code: i32, value: impl FnOnce() -> Option<T>) -> Slice<Option<T>> {
    match code {
        ffi::AX_SUCCESS => Slice::Read(value()),
        ffi::AX_CANNOT_COMPLETE => Slice::Hung,
        _ => Slice::Read(None),
    }
}

/// The bytes of a CFData; `None` for any other CF type (the unmeasured symbol's answer is not
/// trusted to be one).
pub(super) fn data_bytes(data: CfRef) -> Option<Vec<u8>> {
    // SAFETY: plain type-id reads on a live CF value.
    if unsafe { ffi::CFGetTypeID(data) != ffi::CFDataGetTypeID() } {
        return None;
    }
    // SAFETY: `data` is a CFData (checked above).
    let (bytes, length) = unsafe { (ffi::CFDataGetBytePtr(data), ffi::CFDataGetLength(data)) };
    let length = usize::try_from(length).ok()?;
    if length == 0 || bytes.is_null() {
        return Some(Vec::new());
    }
    // SAFETY: the CFData owns `length` (> 0) bytes at the non-null `bytes`.
    Some(unsafe { std::slice::from_raw_parts(bytes, length) }.to_vec())
}

impl RemoteToken for Server {
    fn token(&mut self, element: Element) -> Option<Vec<u8>> {
        let create = self.token.as_ref()?.create;
        // SAFETY: the probed symbol's signature; a +1 CFData or null.
        let data = Owned::new(unsafe { create(self.get(element)?) })?;
        data_bytes(data.get())
    }

    fn resolve(&mut self, token: &[u8]) -> Option<Element> {
        let element = self.token.as_ref()?.named(token)?;
        Some(self.insert(element))
    }

    fn window_number(&mut self, token: &[u8], slice_ms: u64) -> Slice<Option<u32>> {
        let Some(symbols) = self.token.as_ref() else {
            return Slice::Read(None);
        };
        let Some(element) = symbols.element(token, slice_ms) else {
            return Slice::Read(None);
        };
        let mut number = 0;
        // SAFETY: the probed symbol's signature; a live AXUIElement.
        let code = unsafe { (symbols.window)(element.get(), &raw mut number) };
        answered(code, || Some(number))
    }

    fn role(&mut self, token: &[u8], slice_ms: u64) -> Slice<Option<String>> {
        let element = self.token.as_ref().and_then(|s| s.element(token, slice_ms));
        let (Some(element), Some(key)) = (element, cf_string(c"AXRole")) else {
            return Slice::Read(None);
        };
        let mut role: CfRef = std::ptr::null();
        // SAFETY: valid element and key; a success returns a +1 value.
        let code =
            unsafe { ffi::AXUIElementCopyAttributeValue(element.get(), key.get(), &raw mut role) };
        answered(code, || cf::string(Owned::new(role)?.get()))
    }
}
