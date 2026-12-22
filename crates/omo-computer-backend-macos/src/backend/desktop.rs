//! What a Mac is to the backend: the types of its parts, and the parts it has.

use crate::apps;
use crate::ax::seam::AxServer;
use crate::capture::seam::CaptureOs;
use crate::capture::Capturer;
use crate::foreground::seam::Desk;
use crate::foreground::SpaceVisits;
use crate::guard::seam::TapServer;
use crate::hid::{ForegroundInput, HidOs};
use crate::keys::seam::KeyDesk;
use crate::keys::KeyRoute;
use crate::pointer::seam::PointerOs;
use crate::pointer::BackgroundPointer;
use crate::presence::OverlaySource;

use super::host::Host;
use super::inputs::Inputs;
use super::lease::Lease;

/// The Mac the backend is assembled over.
pub trait Desktop: 'static {
    type Capture: CaptureOs;
    type Ax: AxServer + 'static;
    type Pointer: PointerOs + 'static;
    type Keys: KeyDesk + Send + 'static;
    type Front: HidOs + 'static;
    type Desk: Desk + Send;
    type Overlay: OverlaySource + 'static;
    type Host: Host;
    type Taps: TapServer<Tap: 'static> + Clone + 'static;

    /// Runs `work` on the desktop as opening an application sees it, over the session's
    /// accessibility server. `None` when this Mac cannot tell which application is in front.
    fn on_apps<T>(
        ax: &mut Self::Ax,
        work: impl FnOnce(&mut dyn apps::seam::Desk) -> T,
    ) -> Option<T>;
}

/// The parts one Mac has. A route whose private symbols did not resolve is `None`, and what it would
/// do is refused.
pub struct Pieces<D: Desktop> {
    pub capture: Capturer<D::Capture>,
    pub ax: D::Ax,
    pub pointer: Option<BackgroundPointer<D::Pointer>>,
    pub keys: Option<KeyRoute<D::Keys>>,
    pub front: Option<ForegroundInput<D::Front>>,
    pub desk: Option<D::Desk>,
    pub visits: SpaceVisits,
    pub overlay: D::Overlay,
    pub host: D::Host,
}

pub(super) type DesktopInputs<D> =
    Inputs<<D as Desktop>::Pointer, <D as Desktop>::Keys, <D as Desktop>::Front>;
pub(super) type DesktopLease<D> = Lease<
    <D as Desktop>::Desk,
    <D as Desktop>::Pointer,
    <D as Desktop>::Keys,
    <D as Desktop>::Front,
>;
