//! The accessibility bus as one trait: every decision above it runs without a bus.

/// One accessible object: the connection that owns it and its path there.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ObjectId {
    pub bus: String,
    pub path: String,
}

/// Extents as the toolkit reports them. X11 toolkits disagree on whether these are device
/// pixels or pixels before their own window scale.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Extents {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct States {
    /// The window that has the keyboard, on a top-level object.
    pub active: bool,
    pub iconified: bool,
    pub enabled: bool,
    pub focused: bool,
    pub selected: bool,
    pub expandable: bool,
    pub expanded: bool,
    pub checkable: bool,
    pub checked: bool,
}

/// One read of one object. Text the toolkit does not offer is `None`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ObjectFacts {
    /// The AT-SPI role name, such as `push button`.
    pub role: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub accessible_id: Option<String>,
    pub states: States,
    pub extents: Option<Extents>,
    /// The object offers the Text interface.
    pub has_text: bool,
    /// Its text can be written: it offers EditableText and says so in its states.
    pub editable: bool,
    /// The names of its actions, in index order.
    pub actions: Vec<String>,
    pub child_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BusError {
    /// There is no accessibility bus to ask.
    NoBus,
    /// The application did not answer in time. The object may still be there.
    Timeout,
    /// The object is gone, or the call failed.
    Failed(String),
}

/// Characters of a text that one read returns.
pub const TEXT_LIMIT: u16 = 4_096;

pub type BusResult<T> = Result<T, BusError>;

/// Round trips on the accessibility bus. Each one is bounded by one read slice.
pub trait Bus: Send {
    fn now_ms(&self) -> u64;

    /// The root object of every application, with the process that owns it.
    ///
    /// # Errors
    /// The registry cannot be read.
    fn applications(&mut self) -> BusResult<Vec<(u32, ObjectId)>>;

    /// # Errors
    /// The object did not answer or is gone.
    fn children(&mut self, object: &ObjectId) -> BusResult<Vec<ObjectId>>;

    /// # Errors
    /// The object did not answer or is gone.
    fn read(&mut self, object: &ObjectId) -> BusResult<ObjectFacts>;

    /// The start of the object's text, up to [`TEXT_LIMIT`].
    ///
    /// # Errors
    /// The object did not answer or is gone.
    fn text(&mut self, object: &ObjectId) -> BusResult<String>;

    /// Replaces the object's text; `false` when the application refused.
    ///
    /// # Errors
    /// The object did not answer or is gone.
    fn set_text(&mut self, object: &ObjectId, text: &str) -> BusResult<bool>;

    /// Runs action `index`; `false` when the application refused.
    ///
    /// # Errors
    /// The object did not answer or is gone.
    fn act(&mut self, object: &ObjectId, index: i32) -> BusResult<bool>;
}
