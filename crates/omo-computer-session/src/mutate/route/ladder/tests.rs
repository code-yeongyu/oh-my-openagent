use super::*;
use crate::mutate::tests::Run;
use omo_computer_core::backend::{Backend, WindowFilter};
use omo_computer_core::listing::Placement;

#[test]
fn addressed_routes_do_not_depend_on_visibility_or_a_grant() {
    let mut fake = Run::new().fake();
    let caps = fake.capabilities();
    let mut info = fake
        .windows(&WindowFilter::default())
        .unwrap()
        .windows
        .remove(0);
    info.placement = Placement::Other;
    info.is_on_screen = false;
    info.minimized = true;
    let target = Window {
        info: &info,
        facts: WindowRouteFacts::default(),
        toolkit: Some(ToolkitClass::CanvasGl),
        user_in_sibling: true,
    };
    for method in [Method::AxPerform, Method::AxSetValue, Method::MenuSelect] {
        assert_eq!(
            decide(method, None, &target, &caps, false),
            Ok((Route::Ax, None))
        );
    }
    info.minimized = false;
    let expected = Route::BackgroundWindow {
        window: info.id.clone(),
    };
    for (method, focused, primeable) in [
        (Method::Click, false, false),
        (Method::Scroll, false, false),
        (Method::Drag, false, false),
        (Method::TypeText, true, false),
        (Method::Press, false, true),
    ] {
        info.focused = focused;
        let target = Window {
            info: &info,
            facts: WindowRouteFacts {
                key_primeable: primeable,
                wheel: method == Method::Scroll,
                ..Default::default()
            },
            toolkit: None,
            user_in_sibling: false,
        };
        for delivery in [None, Some(Delivery::Background)] {
            assert_eq!(
                decide(method, delivery, &target, &caps, true),
                Ok((expected.clone(), None))
            );
        }
    }
}

#[test]
fn only_automatic_delivery_with_authority_can_escalate_a_pre_send_refusal() {
    let mut fake = Run::new().fake();
    let mut info = fake
        .windows(&WindowFilter::default())
        .unwrap()
        .windows
        .remove(0);
    info.focused = false;
    let normal = WindowRouteFacts::default();
    for (method, facts, toolkit, active, measured, reason) in [
        (
            Method::Click,
            normal,
            None,
            true,
            true,
            Reason::UserActiveInTarget,
        ),
        (Method::Move, normal, None, false, true, Reason::PointerHw),
        (
            Method::TypeText,
            WindowRouteFacts {
                unaddressable: true,
                ..normal
            },
            None,
            true,
            true,
            Reason::WaylandWindowTargeting,
        ),
        (
            Method::Click,
            WindowRouteFacts {
                raises_window: true,
                ..normal
            },
            None,
            false,
            true,
            Reason::ProviderSelfActivates,
        ),
        (
            Method::Click,
            WindowRouteFacts {
                opens_surface: true,
                ..normal
            },
            None,
            false,
            true,
            Reason::ProviderSelfActivates,
        ),
        (
            Method::Click,
            normal,
            Some(ToolkitClass::CanvasGl),
            false,
            true,
            Reason::CanvasGl,
        ),
        (
            Method::Drag,
            WindowRouteFacts {
                cross_window: true,
                ..normal
            },
            None,
            false,
            true,
            Reason::PointerHw,
        ),
        (
            Method::TypeText,
            normal,
            None,
            false,
            true,
            Reason::KeyRouteUnproven,
        ),
        (
            Method::Drag,
            WindowRouteFacts {
                raises_window: true,
                ..normal
            },
            None,
            false,
            true,
            Reason::ProviderSelfActivates,
        ),
        (Method::Scroll, normal, None, false, true, Reason::PointerHw),
        (
            Method::Scroll,
            WindowRouteFacts {
                wheel: true,
                ..normal
            },
            None,
            false,
            false,
            Reason::Toolkit,
        ),
    ] {
        let target = Window {
            info: &info,
            facts,
            toolkit,
            user_in_sibling: active,
        };
        let mut caps = fake.capabilities();
        caps.background_window_input = measured;
        for (delivery, authorized) in [(None, false), (Some(Delivery::Background), true)] {
            assert_eq!(
                decide(method, delivery, &target, &caps, authorized),
                Err(Refusal::new(EngineCode::BackgroundUnavailable, reason))
            );
        }
        let (route, escalation) = decide(method, None, &target, &caps, true).unwrap();
        assert_eq!(route, Route::ForegroundHid);
        let step = escalation.unwrap();
        assert_eq!(step.from, report::Route::BackgroundWindow);
        assert_eq!(step.reason, reason.wire());
    }
}
