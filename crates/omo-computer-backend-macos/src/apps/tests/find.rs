//! Which installed applications a name stands for.

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{bundle, shown, Mac, APP, EDITOR};
use crate::apps::find;

const PATH: &str = "/Applications/Editor.app";

fn paths(mac: &mut Mac, name: &str) -> Vec<String> {
    let found = find(mac, name).expect("readable");
    found.into_iter().map(|app| app.bundle.path).collect()
}

/// On a Mac in another language the folder shows a translated name, and the file keeps its own.
#[test]
fn an_application_is_found_by_its_id_its_shown_name_and_its_file_and_not_started() {
    let mut mac = Mac::idle();
    mac.shown = Some(vec![
        shown("편집기", PATH),
        shown("Other", "/Applications/Other.app"),
    ]);
    for name in ["com.example.editor", "편집기", "editor", "EDITOR"] {
        let found = find(&mut mac, name).expect("readable");
        let [app] = found.as_slice() else {
            panic!("one application for {name}: {found:?}");
        };
        assert_eq!(
            (app.bundle.id.as_str(), app.name.as_str()),
            (EDITOR, "편집기")
        );
        assert_eq!(app.pid, None);
    }
    assert_eq!(paths(&mut mac, "Edit"), [""; 0], "a part of a name is none");
    assert!(mac.is_untouched());
    mac.starts(APP);
    assert_eq!(
        find(&mut mac, "editor").expect("readable")[0].pid,
        Some(APP)
    );
}

#[test]
fn every_copy_is_answered_once_and_an_unreadable_folder_is_no_empty_one() {
    let mut mac = Mac::idle();
    let copy = "/Users/a/Applications/Editor.app";
    mac.installed.push(bundle(EDITOR, copy));
    // A link beside the application resolves to the same path.
    let link = shown("Editor", PATH);
    mac.shown = Some(vec![link.clone(), link, shown("Editor", copy)]);
    for name in [EDITOR, "Editor"] {
        assert_eq!(paths(&mut mac, name), [PATH, copy], "{name}");
    }
    mac.shown = None;
    assert_eq!(
        find(&mut mac, EDITOR),
        Err(Refusal::new(
            EngineCode::Internal,
            Reason::WindowsUnsupported
        ))
    );
}
