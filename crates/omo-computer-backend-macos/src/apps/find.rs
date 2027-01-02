//! The installed applications a name stands for: a bundle id, or what the user calls the application.

use std::path::Path;

use omo_computer_core::backend::BackendResult;

use super::seam::{Bundle, Desk};
use super::UNREADABLE;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub bundle: Bundle,
    /// The name the user sees.
    pub name: String,
    pub pid: Option<u32>,
}

/// The file's own name. On a Mac in another language the user sees a translated one.
fn stem(path: &str) -> &str {
    let stem = Path::new(path).file_stem();
    stem.and_then(|stem| stem.to_str()).unwrap_or(path)
}

/// Every application whose bundle id or name is `name`, ignoring ASCII case. Starts nothing.
///
/// # Errors
/// The folders with the applications cannot be read.
pub fn find<D: Desk + ?Sized>(desk: &mut D, name: &str) -> BackendResult<Vec<Found>> {
    let shown = desk.shown().ok_or(UNREADABLE)?;
    let mut bundles = desk.installed(name);
    for app in &shown {
        let names = [app.name.as_str(), stem(&app.path)];
        if names.iter().any(|known| known.eq_ignore_ascii_case(name)) {
            bundles.extend(desk.bundle_at(&app.path));
        }
    }
    bundles.sort_by(|a, b| a.path.cmp(&b.path));
    bundles.dedup();
    let found = bundles.into_iter().map(|bundle| Found {
        name: shown
            .iter()
            .find(|app| app.path == bundle.path)
            .map_or_else(|| stem(&bundle.path).to_owned(), |app| app.name.clone()),
        pid: desk.processes(&bundle).first().copied(),
        bundle,
    });
    Ok(found.collect())
}
