//! The accessibility tree of a window as the core walk reads it.

use std::io::Write as _;

use omo_computer_core::ax::{
    AxHandle, AxReader, Evidence, NativeObject, NodeRead, RootRead, Slice, WindowKey,
};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Rect;

use crate::bus::{Bus, BusError, ObjectFacts, ObjectId};
use crate::objects::{Context, Objects};
use crate::owner::{join, unit, NativeWindow, WindowSource};

/// A password field: its contents are never read.
pub(crate) const PASSWORD: &str = "password text";

pub struct AtspiTree<B, W> {
    pub(crate) bus: B,
    pub(crate) windows: W,
    pub(crate) objects: Objects,
    /// The last children list, so a long one is asked for once and not once per batch.
    listed: Option<(AxHandle, Vec<ObjectId>)>,
}

fn role(native: &str) -> String {
    match native {
        "button" | "push button" | "push button menu" => "button",
        "toggle button" => "togglebutton",
        "check box" | "check menu item" => "checkbox",
        "radio button" | "radio menu item" => "radio",
        "text" | "entry" | "editbar" | PASSWORD => "textfield",
        "menu item" | "tearoff menu item" => "menuitem",
        "label" | "static" | "paragraph" => "text",
        "frame" => "window",
        "spin button" => "slider",
        "page tab" => "tab",
        "page tab list" => "tablist",
        "document web" | "document frame" => "webarea",
        "icon" => "image",
        "" => "unknown",
        other => return other.replace(' ', ""),
    }
    .to_owned()
}

fn node(
    object: AxHandle,
    facts: ObjectFacts,
    value: Option<String>,
    points: Option<f64>,
) -> NodeRead {
    let text = |field: Option<String>| field.filter(|text| !text.is_empty());
    let (title, description) = (text(facts.name), text(facts.description));
    let states = facts.states;
    let bounds = facts
        .extents
        .zip(points)
        .filter(|(e, _)| e.width > 0 && e.height > 0)
        .map(|(e, points)| Rect {
            x: f64::from(e.x) * points,
            y: f64::from(e.y) * points,
            width: f64::from(e.width) * points,
            height: f64::from(e.height) * points,
        });
    NodeRead {
        handle: Some(object),
        object: Some(NativeObject(object.0)),
        role: role(&facts.role),
        secure: facts.role == PASSWORD,
        native_role: Some(facts.role),
        evidence: Evidence::of(title.is_some(), value.is_some(), description.is_some()),
        title,
        description,
        value,
        native_id: text(facts.accessible_id),
        enabled: Some(states.enabled),
        focused: Some(states.focused),
        selected: Some(states.selected),
        expanded: states.expandable.then_some(states.expanded),
        checked: states.checkable.then_some(states.checked),
        actions: facts.actions,
        bounds,
        child_count: facts.child_count,
    }
}

impl<B: Bus, W: WindowSource> AtspiTree<B, W> {
    #[must_use]
    pub fn new(bus: B, windows: W) -> Self {
        Self {
            bus,
            windows,
            objects: Objects::default(),
            listed: None,
        }
    }

    /// Reads one object into the walk's shape; `None` when it is gone.
    fn element(&mut self, object: &ObjectId, context: &Context) -> Slice<Option<NodeRead>> {
        match self.bus.read(object) {
            Ok(facts) => self.with_value(object, facts, context),
            Err(BusError::Timeout) => Slice::Hung,
            Err(BusError::NoBus | BusError::Failed(_)) => Slice::Read(None),
        }
    }

    fn with_value(
        &mut self,
        object: &ObjectId,
        facts: ObjectFacts,
        context: &Context,
    ) -> Slice<Option<NodeRead>> {
        let holds_text = matches!(
            facts.role.as_str(),
            "text" | "entry" | "editbar" | "spin button" | "terminal"
        );
        let value = if facts.has_text && holds_text {
            match self.bus.text(object) {
                Ok(text) => Some(text),
                Err(BusError::Timeout) => return Slice::Hung,
                Err(BusError::NoBus | BusError::Failed(_)) => None,
            }
        } else {
            None
        };
        let handle = self.objects.handle(object, context);
        Slice::Read(Some(node(handle, facts, value, context.points)))
    }

    fn frame(
        &mut self,
        target: &NativeWindow,
        windows: &[NativeWindow],
    ) -> BackendResult<(ObjectId, ObjectFacts)> {
        if let Some(object) = &target.object {
            let facts = self.bus.read(object).map_err(|error| refused(&error))?;
            return Ok((object.clone(), facts));
        }
        let mut applications = self.bus.applications().map_err(|error| refused(&error))?;
        applications.retain(|(pid, _)| *pid == target.pid);
        if applications.is_empty() {
            return Err(Refusal::new(EngineCode::AxUnsupported, Reason::NotOnBus));
        }
        let mut frames = Vec::new();
        for (_, application) in applications {
            for frame in self
                .bus
                .children(&application)
                .map_err(|error| refused(&error))?
            {
                let facts = self.bus.read(&frame).map_err(|error| refused(&error))?;
                frames.push((frame, facts));
            }
        }
        join(target, windows, frames)
    }
}

fn refused(error: &BusError) -> Refusal {
    match error {
        BusError::NoBus => Refusal::new(EngineCode::AxUnsupported, Reason::NotOnBus),
        BusError::Timeout => Refusal::bare(EngineCode::AxFailed),
        BusError::Failed(detail) => {
            let _ = writeln!(std::io::stderr(), "omo-computer-backend-atspi: {detail}");
            Refusal::bare(EngineCode::AxFailed)
        }
    }
}

impl<B: Bus, W: WindowSource> AxReader for AtspiTree<B, W> {
    fn now_ms(&self) -> u64 {
        self.bus.now_ms()
    }

    fn root(&mut self, window: &str) -> BackendResult<RootRead> {
        let windows = self.windows.windows();
        let target = windows
            .iter()
            .find(|native| native.id == window)
            .ok_or(Refusal::bare(EngineCode::WindowNotFound))?;
        let (object, facts) = self.frame(target, &windows)?;
        let context = Context {
            window: target.id.clone(),
            pid: target.pid,
            process_start: target.process_start,
            points: unit(facts.extents, target).map(|unit| unit / target.scale),
        };
        let Slice::Read(Some(node)) = self.with_value(&object, facts, &context) else {
            return Err(Refusal::bare(EngineCode::AxFailed));
        };
        Ok(RootRead {
            window: WindowKey {
                id: context.window,
                pid: context.pid,
                process_start: context.process_start,
            },
            app: target.app.clone(),
            focused: target.focused,
            node,
        })
    }

    fn children(&mut self, parent: AxHandle, from: u32, slice_ms: u64) -> Slice<Vec<NodeRead>> {
        let start = self.bus.now_ms();
        let Some((object, context)) = self.objects.get(parent) else {
            return Slice::Read(Vec::new());
        };
        let kept = self.listed.take_if(|(of, _)| from > 0 && *of == parent);
        let children = match kept {
            Some((_, children)) => children,
            None => match self.bus.children(&object) {
                Ok(children) => children,
                Err(BusError::Timeout) => return Slice::Hung,
                Err(BusError::NoBus | BusError::Failed(_)) => return Slice::Read(Vec::new()),
            },
        };
        let mut read = Vec::new();
        for child in children
            .iter()
            .skip(usize::try_from(from).unwrap_or(usize::MAX))
        {
            if !read.is_empty() && self.bus.now_ms().saturating_sub(start) >= slice_ms {
                break;
            }
            match self.element(child, &context) {
                Slice::Read(Some(node)) => read.push(node),
                // The walk records a child that is gone, or did not answer, as a cut.
                Slice::Hung if read.is_empty() => return Slice::Hung,
                Slice::Read(None) | Slice::Hung => break,
            }
        }
        self.listed = Some((parent, children));
        Slice::Read(read)
    }

    fn node(&mut self, handle: AxHandle, _slice_ms: u64) -> Slice<Option<NodeRead>> {
        match self.objects.get(handle) {
            Some((object, context)) => self.element(&object, &context),
            None => Slice::Read(None),
        }
    }
}
