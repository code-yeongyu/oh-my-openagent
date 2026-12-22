//! Installed applications and the launch that leaves them in the background, through the public
//! Launch Services calls.

use std::ffi::{c_void, CString};
use std::path::{Path, PathBuf};

use crate::apps::seam::{Bundle, Shown};
use crate::capture::os::cf::{self, cf_string, CfRef, Owned};
use crate::capture::os::process;

/// `kLSLaunchDefaults`, `kLSLaunchDontAddToRecents`, `kLSLaunchDontSwitch` and `kLSLaunchAsync`.
const IN_THE_BACKGROUND: u32 = 0x1 | 0x100 | 0x200 | 0x1_0000;

/// `LSLaunchURLSpec`. The header packs it to two bytes; the four bytes after the flags are part of
/// a null pointer under either packing.
#[repr(C)]
struct LaunchSpec {
    app: CfRef,
    items: CfRef,
    parameters: *const c_void,
    flags: u32,
    context: [u32; 3],
}

#[link(name = "CoreServices", kind = "framework")]
unsafe extern "C" {
    fn LSCopyApplicationURLsForBundleIdentifier(id: CfRef, error: *mut CfRef) -> CfRef;
    fn LSOpenFromURLSpec(spec: *const LaunchSpec, launched: *mut CfRef) -> i32;
}

/// Every copy Launch Services knows, one per real path.
pub fn installed(id: &str) -> Vec<Bundle> {
    let Some(id) = CString::new(id).ok().and_then(|id| cf_string(&id)) else {
        return Vec::new();
    };
    // SAFETY: a live CFString; the error is not asked for; the result is a +1 CFArray or null.
    let urls = Owned::new(unsafe {
        LSCopyApplicationURLsForBundleIdentifier(id.get(), std::ptr::null_mut())
    });
    let Some(urls) = urls else {
        return Vec::new();
    };
    // SAFETY: `urls` is a CFArray.
    let count = unsafe { cf::CFArrayGetCount(urls.get()) };
    let mut bundles: Vec<Bundle> = (0..count)
        // SAFETY: `index` is in bounds; the array owns the CFURL.
        .filter_map(|index| {
            process::url_path(unsafe { cf::CFArrayGetValueAtIndex(urls.get(), index) })
        })
        .filter_map(|path| bundle_at(&path))
        .collect();
    bundles.sort_by(|a, b| a.path.cmp(&b.path));
    bundles.dedup();
    bundles
}

/// Where macOS keeps applications for every user. Each user may have `~/Applications` as well.
const FOLDERS: [&str; 2] = ["/Applications", "/System/Applications"];
/// The one application among the system's own services that has windows.
const FINDER: &str = "/System/Library/CoreServices/Finder.app";

fn is_app(path: &Path) -> bool {
    path.extension().is_some_and(|extension| extension == "app")
}

fn entries(folder: &Path) -> Option<Vec<PathBuf>> {
    let listed = std::fs::read_dir(folder).ok()?;
    Some(listed.flatten().map(|entry| entry.path()).collect())
}

/// The applications in those folders and in the folders directly below them.
pub fn shown() -> Option<Vec<Shown>> {
    let mut paths = vec![PathBuf::from(FINDER)];
    for folder in FOLDERS {
        paths.extend(entries(folder.as_ref())?);
    }
    if let Some(home) = std::env::var_os("HOME") {
        paths.extend(entries(&Path::new(&home).join("Applications")).unwrap_or_default());
    }
    let (mut apps, folders): (Vec<_>, Vec<_>) = paths.into_iter().partition(|path| is_app(path));
    let below = folders.iter().filter_map(|folder| entries(folder));
    apps.extend(below.flatten().filter(|path| is_app(path)));
    let shown = apps.iter().filter_map(|app| {
        let path = app.canonicalize().ok()?;
        Some(Shown {
            name: process::shown_name(app)?,
            path: path.to_str()?.to_owned(),
        })
    });
    Some(shown.collect())
}

pub fn bundle_at(path: &Path) -> Option<Bundle> {
    let path = path.canonicalize().ok()?;
    if !is_app(&path) {
        return None;
    }
    let (id, executable) = process::application(&path)?;
    Some(Bundle {
        id,
        path: path.to_str()?.to_owned(),
        executable: executable.to_str()?.to_owned(),
    })
}

pub fn launch(bundle: &Bundle) -> bool {
    let Some(app) = process::path_url(Path::new(&bundle.path)) else {
        return false;
    };
    let spec = LaunchSpec {
        app: app.get(),
        items: std::ptr::null(),
        parameters: std::ptr::null(),
        flags: IN_THE_BACKGROUND,
        context: [0; 3],
    };
    // SAFETY: `spec` and the CFURL in it outlive the call; the launched URL is not asked for.
    unsafe { LSOpenFromURLSpec(&raw const spec, std::ptr::null_mut()) == 0 }
}

#[cfg(test)]
mod tests {
    use super::{bundle_at, installed, shown};

    #[test]
    fn an_installed_application_is_found_by_id_and_by_path() {
        let found = installed("com.apple.TextEdit");
        let [editor] = found.as_slice() else {
            panic!("one TextEdit: {found:?}");
        };
        assert_eq!(bundle_at(editor.path.as_ref()).as_ref(), Some(editor));
        assert_eq!(installed("com.example.no-such-application"), []);
        assert_eq!(bundle_at("/Applications".as_ref()), None);
        let listed = shown().expect("the application folders");
        assert!(listed.iter().any(|app| app.path == editor.path));
    }
}
