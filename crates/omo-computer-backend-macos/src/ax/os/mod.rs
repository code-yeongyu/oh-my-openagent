//! The live macOS AX server: `AXUIElement` calls with a per-IPC messaging timeout, elements
//! interned in a table (one id per element), the observer thread, and the private remote-token
//! pair behind its probe.

pub(crate) mod app;
pub(crate) mod ffi;
pub(crate) mod observer;
pub(crate) mod process_query;
mod server;
#[cfg(test)]
mod tests;
mod token;
pub(crate) mod values;

pub(crate) use observer::window_of;
pub use server::Server;
pub(crate) use values::ax_elements;
