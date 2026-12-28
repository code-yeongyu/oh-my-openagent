//! The hosted live legs: a second process posts real, untagged input at the hooks. Only the
//! disposable hosted Windows job runs them, and only in the session at its console.

mod app;
#[path = "../../../tests/front/foremost.rs"]
mod foremost;
#[path = "../../../tests/front/mod.rs"]
mod front;
mod helper;
mod post;

use std::sync::mpsc::Sender;
use std::time::{Duration, Instant};

use omo_computer_backend_fake::{
    fixtures_dir, FakeBackend, FakeClock, FakeScenario, RecordingSink, StopPathScript,
};
use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_session::Session;
use serde_json::json;
use windows::Win32::Foundation::{CloseHandle, HANDLE, LPARAM, POINT, WPARAM};
use windows::Win32::System::Threading::{
    OpenThread, ResumeThread, SuspendThread, THREAD_SUSPEND_RESUME,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, PostThreadMessageW, SetCursorPos, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEWHEEL,
    WM_QUIT,
};

use super::{start, DesktopHooks, HookThread, Kind};
use crate::guard::judge::Judge;
use crate::guard::seam::HookServer;
use crate::guard::Win32InputGuard;
use app::{until, App};
use helper::{answer, Helper};
use post::{click, key, motion, post, wheel};

/// As wide as a session's tag, which uses all 64 bits.
const TAG: u64 = 0x9E37_79B9_7F4A_7C15;
const P: u16 = 0x50;
const Q: u16 = 0x51;
const R: u16 = 0x52;
const ESCAPE: u16 = 0x1B;

const fn policy(hold: bool) -> GuardPolicy {
    GuardPolicy {
        engine_tag: Some(TAG),
        hold,
    }
}

fn engine_tag() -> usize {
    usize::try_from(TAG).expect("a 64-bit tag")
}

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtSuspendProcess(process: HANDLE) -> i32;
}

/// Helper: posts what it is told, checking the console before each post.
#[test]
#[ignore = "the second process of the live legs"]
fn poster() {
    answer(Ok(()), |line| {
        let words: Vec<&str> = line.split(' ').collect();
        let tagged = |tag: &str| tag.parse::<usize>().map_err(|_| "a tag");
        match words[..] {
            ["tap", code, tag] => {
                let code = code.parse().map_err(|_| "a key code")?;
                let tag = tagged(tag)?;
                post(&[key(code, false, tag)])?;
                post(&[key(code, true, tag)])
            }
            ["move", x, y, tag] => {
                let x = x.parse().map_err(|_| "a distance")?;
                let y = y.parse().map_err(|_| "a distance")?;
                post(&[motion(x, y, tagged(tag)?)])
            }
            ["click", tag] => post(&click(tagged(tag)?)),
            ["wheel", tag] => post(&[wheel(tagged(tag)?)]),
            _ => Err(format!("unknown command {line:?}")),
        }
    });
}

/// Helper: holds the user's input until it is killed.
#[test]
#[ignore = "the guard process of the live legs"]
fn guard_host() {
    let mut guard = Win32InputGuard::new(DesktopHooks);
    let armed = guard.arm(policy(true)).map_err(|why| format!("{why:?}"));
    answer(armed, |_| Ok(()));
}

#[test]
#[ignore = "posts input: only the disposable hosted Windows job runs it"]
fn a_second_process_key_is_dropped_and_ends_the_lease() {
    let app = App::in_front();
    let mut person = Helper::start("poster");
    let path = fixtures_dir().join("v3-lease-guard-key.json");
    let script = FakeScenario::load(&path).expect("scenario");
    let backend = FakeBackend::with_parts(script, FakeClock::default(), RecordingSink::default())
        .with_stop_path(StopPathScript::Live);
    let mut session = Session::new(Box::new(backend));
    session.set_input_guard(Box::new(Win32InputGuard::new(DesktopHooks)));
    let params = |value| serde_json::from_value(value).expect("params");
    session.open(params(json!({}))).expect("opens");
    session.stop_path_start(serde_json::from_value(json!({})).expect("params"));
    let grant = json!({"reason": "live leg"});
    session.control_grant(serde_json::from_value(grant).expect("params"));
    person.tap(Q);
    assert_eq!(app.pressed_up_to(Q), [Q], "no lease, no guard");
    session.control_acquire().expect("the lease begins");
    assert!(session.holds_lease());

    let posted = Instant::now();
    person.tap(P);
    until("the lease ended", || !session.holds_lease());
    let ended = posted.elapsed();
    person.tap(Q);
    let seen = app.pressed_up_to(Q);
    println!(
        "LEG guard-key lease_ended=true ms={} app_saw={seen:x?} posted=[{P:x}, {Q:x}]",
        ended.as_millis()
    );
    assert_eq!(seen, [Q], "the key that ended the lease reached the app");
}

#[test]
#[ignore = "posts input: only the disposable hosted Windows job runs it"]
fn an_escape_gives_the_desktop_back_while_the_session_is_busy() {
    let app = App::in_front();
    let mut person = Helper::start("poster");
    for hold in [false, true] {
        let mut guard = Win32InputGuard::new(DesktopHooks);
        guard.arm(policy(hold)).expect("arms");
        person.tap_tagged(R, engine_tag());
        assert_eq!(app.pressed_up_to(R), [R], "the engine's own key passes");
        if hold {
            person.tap(P);
        }
        // From here to the poll below the session does nothing at all.
        let posted = Instant::now();
        person.tap(ESCAPE);
        person.tap(Q);
        let seen = app.pressed_up_to(Q);
        let back = posted.elapsed();
        person.tap_tagged(R, engine_tag());
        person.tap(Q);
        let after = app.pressed_up_to(Q);
        let signal = guard.poll();
        println!(
            "LEG guard-escape hold={hold} back_ms={} app_saw={seen:x?} engine_after={after:x?} signal={signal:?}",
            back.as_millis()
        );
        assert_eq!(seen, [Q]);
        assert_eq!(after, [Q], "the engine typed after the Escape");
        assert_eq!(signal, Ok(Some(GuardSignal::Escape)));
    }
}

/// The guard without its mouse hook.
struct KeyboardOnly;

impl HookServer for KeyboardOnly {
    type Hooks = HookThread;

    fn lost_after(&self) -> Option<Duration> {
        DesktopHooks.lost_after()
    }

    fn now(&self) -> Instant {
        DesktopHooks.now()
    }

    fn install(&mut self, judge: Judge, beats: Sender<Instant>) -> Option<HookThread> {
        start(&[Kind::Keyboard], judge, beats)
    }
}

fn pointer() -> (i32, i32) {
    let mut at = POINT::default();
    // SAFETY: `at` is a live local.
    unsafe { GetCursorPos(&raw mut at) }.expect("the pointer reads");
    (at.x, at.y)
}

/// Whether a second process's pointer move reached the desktop, and what the guard said.
fn move_under<S: HookServer>(server: S, person: &mut Helper) -> (bool, Option<GuardSignal>) {
    let mut guard = Win32InputGuard::new(server);
    guard.arm(policy(false)).expect("arms");
    let before = pointer();
    person.ask("move 20 0 0");
    let mut seen = (false, None);
    until("the move had an effect", || {
        seen = (pointer() != before, guard.poll().expect("the guard lives"));
        seen != (false, None)
    });
    seen
}

#[test]
#[ignore = "posts input: only the disposable hosted Windows job runs it"]
fn a_second_process_pointer_move_yields_only_with_the_mouse_hook() {
    let mut person = Helper::start("poster");
    let guarded = move_under(DesktopHooks, &mut person);
    let without = move_under(KeyboardOnly, &mut person);
    println!("LEG guard-pointer both_hooks={guarded:?} without_mouse_hook={without:?}");
    assert_eq!(guarded, (false, Some(GuardSignal::Human)));
    assert_eq!(without, (true, None), "the check misses a missing hook");
}

/// A second process moves the pointer with the engine's tag, which every guard lets through.
fn engine_move(person: &mut Helper, tag: u64) {
    let before = pointer();
    person.ask(&format!("move 20 0 {tag}"));
    until("the engine's move arrived", || pointer() != before);
}

#[test]
#[ignore = "posts input: only the disposable hosted Windows job runs it"]
fn a_second_process_click_passes_with_the_engines_tag_and_is_withheld_without_it() {
    let mut person = Helper::start("poster");
    // The top bit of the half a mouse hook sees is clear in the one tag and set in the other.
    for (hold, tag) in [false, true]
        .into_iter()
        .flat_map(|hold| [(hold, TAG), (hold, TAG.rotate_left(32))])
    {
        // A window of its own per round, so that two clicks never make a double click.
        let app = App::in_front();
        // SAFETY: a move by value, onto the app.
        unsafe { SetCursorPos(300, 300) }.expect("the pointer moves");
        let mut guard = Win32InputGuard::new(DesktopHooks);
        guard
            .arm(GuardPolicy {
                engine_tag: Some(tag),
                hold,
            })
            .expect("arms");
        engine_move(&mut person, tag);
        person.ask(&format!("click {tag}"));
        person.ask(&format!("wheel {tag}"));
        let engine = app.pointed_up_to(WM_MOUSEWHEEL);
        let quiet = guard.poll();

        person.ask("click 0");
        // Input is judged in order: once this move is through, the click was judged.
        engine_move(&mut person, tag);
        let signal = guard.poll();
        assert_eq!(guard.disarm(), None, "a signal was left unread");
        person.ask("wheel 0");
        let user = app.pointed_up_to(WM_MOUSEWHEEL);
        println!(
            "LEG guard-mouse hold={hold} tag={tag:#x} engine={engine:x?} signal={quiet:?} user={user:x?} signal={signal:?}"
        );
        assert_eq!(engine, [WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEWHEEL]);
        assert_eq!(quiet, Ok(None), "the engine's own input ended the lease");
        assert_eq!(user, [WM_MOUSEWHEEL], "the user's click reached the app");
        assert_eq!(signal, Ok((!hold).then_some(GuardSignal::Human)));
    }
}

/// A second process's key is withheld, then `lose` takes the guard away: how long until the
/// next key's press gets through. Its release is posted before this returns, and with a suspended
/// process Windows waits for the hook once more for that.
fn back_after(app: &App, person: &mut Helper, lose: impl FnOnce()) -> Duration {
    person.tap(P);
    person.tap_tagged(R, engine_tag());
    assert_eq!(app.pressed_up_to(R), [R], "the guard withholds");
    lose();
    let lost = Instant::now();
    person.tap(Q);
    let (seen, at) = app.next_press();
    assert_eq!(seen, Q);
    at.duration_since(lost)
}

#[test]
#[ignore = "posts input: only the disposable hosted Windows job runs it"]
fn a_killed_or_suspended_guard_process_gives_the_input_back() {
    let app = App::in_front();
    let mut person = Helper::start("poster");
    let mut host = Helper::start("guard_host");
    let killed = back_after(&app, &mut person, || {
        host.child.kill().expect("killed");
        host.child.wait().expect("ended");
    });
    println!("LEG guard-process killed back_ms={}", killed.as_millis());

    let host = Helper::start("guard_host");
    let suspended = back_after(&app, &mut person, || {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: the handle of a child this test owns and has not waited for.
        let status = unsafe { NtSuspendProcess(HANDLE(host.child.as_raw_handle())) };
        assert_eq!(status, 0, "UNMEASURED: the process was not suspended");
    });
    println!(
        "LEG guard-process suspended back_ms={}",
        suspended.as_millis()
    );
}

#[test]
#[ignore = "posts input: only the disposable hosted Windows job runs it"]
fn a_dead_or_suspended_hook_thread_gives_the_input_back_and_ends_the_lease() {
    let app = App::in_front();
    let mut person = Helper::start("poster");
    for is_suspended in [false, true] {
        let mut guard = Win32InputGuard::new(DesktopHooks);
        guard.arm(policy(true)).expect("arms");
        let id = guard.armed.as_ref().expect("armed").hooks.id;
        // SAFETY: opens a live thread of this process; closed below.
        let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, false, id) }.expect("opens");
        let mut polled = None;
        let back = back_after(&app, &mut person, || {
            if is_suspended {
                // SAFETY: that thread holds no lock while it waits for a message.
                assert_ne!(unsafe { SuspendThread(thread) }, u32::MAX, "suspended");
            } else {
                // SAFETY: a message by value; the hooks' thread leaves its loop.
                unsafe { PostThreadMessageW(id, WM_QUIT, WPARAM(0), LPARAM(0)) }.expect("told");
            }
        });
        let lost = Instant::now();
        until("the guard reported its loss", || {
            polled = guard.poll().err();
            polled.is_some()
        });
        println!(
            "LEG guard-thread suspended={is_suspended} back_ms={} loss_reported_ms={} poll={polled:?}",
            back.as_millis(),
            (back + lost.elapsed()).as_millis()
        );
        // SAFETY: the handle opened above, used for the last time.
        unsafe {
            ResumeThread(thread);
            CloseHandle(thread).expect("closes");
        }
    }
}
