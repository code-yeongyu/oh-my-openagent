//! The objects a session has seen, each under one handle for as long as it is remembered.

use std::collections::BTreeMap;

use omo_computer_core::ax::{AxHandle, RETAINED_OBJECTS};

use crate::bus::ObjectId;

/// The window an object was read in, and how its extents are counted.
#[derive(Debug, Clone, PartialEq)]
pub struct Context {
    pub window: String,
    pub pid: u32,
    pub process_start: u64,
    /// Logical points per unit of the object's extents; `None` when they place nothing.
    pub points: Option<f64>,
}

#[derive(Debug, Default)]
pub struct Objects {
    next: u64,
    handles: BTreeMap<ObjectId, u64>,
    known: BTreeMap<u64, (ObjectId, Context)>,
}

impl Objects {
    /// A handle is never given to a second object, so an old one can only read as gone.
    pub fn handle(&mut self, object: &ObjectId, context: &Context) -> AxHandle {
        let handle = self.handles.get(object).copied().unwrap_or_else(|| {
            if self.known.len() >= RETAINED_OBJECTS {
                self.handles.clear();
                self.known.clear();
            }
            self.next += 1;
            self.handles.insert(object.clone(), self.next);
            self.next
        });
        self.known.insert(handle, (object.clone(), context.clone()));
        AxHandle(handle)
    }

    pub fn get(&self, handle: AxHandle) -> Option<(ObjectId, Context)> {
        self.known.get(&handle.0).cloned()
    }
}
