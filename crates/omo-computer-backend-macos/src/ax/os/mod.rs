//! The live macOS AX server: `AXUIElement` calls with a per-IPC messaging timeout, elements
//! interned in a table (one id per element), the observer thread, and the private remote-token
//! pair behind its probe.

pub(crate) mod ffi;
mod observer;
mod process_query;
mod server;
#[cfg(test)]
mod tests;
mod token;
mod values;

pub(crate) use observer::window_of;
pub use server::Server;
pub(crate) use values::ax_elements;
