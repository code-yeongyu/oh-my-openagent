//! A scripted accessibility tree that counts the actions it is given.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::bus::{Bus, BusError, BusResult, Extents, ObjectFacts, ObjectId, States, TEXT_LIMIT};
use crate::owner::{NativeWindow, WindowSource};

pub const PID: u32 = 4242;

#[derive(Default)]
pub struct Scene {
    pub objects: BTreeMap<ObjectId, (ObjectFacts, Vec<ObjectId>)>,
    pub texts: BTreeMap<ObjectId, String>,
    pub applications: Vec<(u32, ObjectId)>,
    pub windows: Vec<NativeWindow>,
    pub hung: Vec<ObjectId>,
    pub no_bus: bool,
    pub acted: Vec<(ObjectId, i32)>,
    pub act: Option<BusResult<bool>>,
    pub written: Vec<(ObjectId, String)>,
    /// The answer to a write, which then changes nothing.
    pub write: Option<BusResult<bool>>,
    pub now_ms: u64,
    pub read_ms: u64,
    pub children_calls: u32,
}

#[derive(Clone, Default)]
pub struct Fake(Arc<Mutex<Scene>>);

pub fn id(path: &str) -> ObjectId {
    ObjectId {
        bus: ":1.7".into(),
        path: path.into(),
    }
}

pub fn facts(role: &str, name: &str) -> ObjectFacts {
    ObjectFacts {
        role: role.into(),
        name: Some(name.into()),
        states: States {
            enabled: true,
            ..States::default()
        },
        ..ObjectFacts::default()
    }
}

pub fn extents(x: i32, y: i32, width: i32, height: i32) -> Extents {
    Extents {
        x,
        y,
        width,
        height,
    }
}

pub fn window(id: &str, title: &str, bounds: Extents, scale: f64) -> NativeWindow {
    NativeWindow {
        id: id.into(),
        object: None,
        app: "Editor".into(),
        pid: PID,
        process_start: 777,
        title: title.into(),
        focused: false,
        bounds,
        scale,
    }
}

impl Fake {
    /// Window 9, "Notes", with a button, a text entry and a password entry.
    pub fn notes(scale: f64, unit: i32) -> Self {
        let fake = Self::default();
        let px = |value: i32| value * unit;
        {
            let mut scene = fake.scene();
            scene.applications = vec![(PID, id("/app")), (1, id("/other"))];
            scene.windows = vec![window(
                "9",
                "Notes",
                extents(px(300), px(200), px(400), px(300)),
                scale,
            )];
        }
        let placed = |mut facts: ObjectFacts, x, y| {
            facts.extents = Some(extents(x, y, 80, 20));
            facts
        };
        fake.put("/app", facts("application", "editor"), &["/frame"]);
        let mut frame = facts("frame", "Notes");
        frame.extents = Some(extents(300, 176, 400, 324));
        fake.put("/frame", frame, &["/save", "/body", "/secret"]);
        let mut save = placed(facts("push button", "Save"), 310, 210);
        save.actions = vec!["press".into(), "release".into(), "click".into()];
        fake.put("/save", save, &[]);
        let mut body = placed(facts("text", ""), 310, 240);
        body.has_text = true;
        body.editable = true;
        fake.put("/body", body.clone(), &[]);
        body.role = "password text".into();
        fake.put("/secret", body, &[]);
        fake.scene().texts.extend([
            (id("/body"), "hello".into()),
            (id("/secret"), "hunter2".into()),
        ]);
        fake
    }

    pub fn scene(&self) -> MutexGuard<'_, Scene> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn put(&self, path: &str, mut facts: ObjectFacts, children: &[&str]) {
        facts.child_count = u32::try_from(children.len()).expect("few");
        let children = children.iter().map(|child| id(child)).collect();
        self.scene().objects.insert(id(path), (facts, children));
    }

    fn answer<T>(
        &self,
        object: &ObjectId,
        value: impl FnOnce(&Scene) -> Option<T>,
    ) -> BusResult<T> {
        let mut scene = self.scene();
        scene.now_ms += scene.read_ms;
        if scene.no_bus {
            return Err(BusError::NoBus);
        }
        if scene.hung.contains(object) {
            return Err(BusError::Timeout);
        }
        value(&scene).ok_or(BusError::Failed("unknown object".into()))
    }
}

impl WindowSource for Fake {
    fn windows(&mut self) -> Vec<NativeWindow> {
        self.scene().windows.clone()
    }
}

impl Bus for Fake {
    fn now_ms(&self) -> u64 {
        self.scene().now_ms
    }

    fn applications(&mut self) -> BusResult<Vec<(u32, ObjectId)>> {
        self.answer(&id("/registry"), |scene| Some(scene.applications.clone()))
    }

    fn children(&mut self, object: &ObjectId) -> BusResult<Vec<ObjectId>> {
        self.scene().children_calls += 1;
        self.answer(object, |scene| {
            scene
                .objects
                .get(object)
                .map(|(_, children)| children.clone())
        })
    }

    fn read(&mut self, object: &ObjectId) -> BusResult<ObjectFacts> {
        self.answer(object, |scene| {
            scene.objects.get(object).map(|(facts, _)| facts.clone())
        })
    }

    fn text(&mut self, object: &ObjectId) -> BusResult<String> {
        self.answer(object, |scene| {
            let text = scene.texts.get(object)?;
            Some(text.chars().take(usize::from(TEXT_LIMIT)).collect())
        })
    }

    fn set_text(&mut self, object: &ObjectId, text: &str) -> BusResult<bool> {
        let mut scene = self.scene();
        scene.written.push((object.clone(), text.to_owned()));
        if let Some(answer) = scene.write.clone() {
            return answer;
        }
        scene.texts.insert(object.clone(), text.to_owned());
        Ok(true)
    }

    fn act(&mut self, object: &ObjectId, index: i32) -> BusResult<bool> {
        let mut scene = self.scene();
        scene.acted.push((object.clone(), index));
        scene.act.clone().unwrap_or(Ok(true))
    }
}
