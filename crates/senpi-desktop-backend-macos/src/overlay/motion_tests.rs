use super::motion::{cocoa_origin, Motion};

#[test]
fn first_target_starts_at_the_target_not_the_real_pointer() {
    let mut cursor = Motion::default();
    cursor.target(125.0, 80.0, 0.0);
    let frame = cursor.frame(0.0).unwrap();
    assert_eq!((frame.x, frame.y, frame.alpha), (125.0, 80.0, 1.0));
}

#[test]
fn retargeting_glides_from_the_current_rendered_position() {
    let mut cursor = Motion::default();
    cursor.target(0.0, 0.0, 0.0);
    cursor.target(100.0, 0.0, 10.0);
    let halfway = cursor.frame(100.0).unwrap();
    assert!((halfway.x - 50.0).abs() < 1e-6);
    cursor.target(200.0, 20.0, 100.0);
    let restarted = cursor.frame(100.0).unwrap();
    assert!((restarted.x - halfway.x).abs() < 1e-6);
    let arrived = cursor.frame(280.0).unwrap();
    assert_eq!((arrived.x, arrived.y), (200.0, 20.0));
}

#[test]
fn idle_fades_without_wall_clock_sleeps() {
    let mut cursor = Motion::default();
    cursor.target(10.0, 10.0, 50.0);
    assert_eq!(cursor.frame(1050.0).unwrap().alpha, 1.0);
    assert!((cursor.frame(1140.0).unwrap().alpha - 0.5).abs() < 1e-6);
    assert_eq!(cursor.frame(1230.0).unwrap().alpha, 0.0);
}

#[test]
fn continuous_gesture_targets_keep_the_cursor_visible_then_fade_after_the_last_point() {
    let mut cursor = Motion::default();
    for (index, time) in [0.0, 900.0, 1800.0, 2700.0].into_iter().enumerate() {
        cursor.target(f64::from(u32::try_from(index).unwrap()) * 40.0, 80.0, time);
        assert_eq!(cursor.frame(time).unwrap().alpha, 1.0);
    }
    let arrived = cursor.frame(2880.0).unwrap();
    assert_eq!((arrived.x, arrived.y), (120.0, 80.0));
    assert_eq!(cursor.frame(3700.0).unwrap().alpha, 1.0);
    assert_eq!(cursor.frame(3880.0).unwrap().alpha, 0.0);
}

#[test]
fn input_cannot_reveal_the_cursor_during_capture() {
    let mut cursor = Motion::default();
    cursor.target(10.0, 10.0, 0.0);
    cursor.suspend(7);
    cursor.target(20.0, 20.0, 100.0);
    assert_eq!(cursor.frame(100.0).unwrap().alpha, 0.0);
    cursor.resume(6);
    assert_eq!(cursor.frame(150.0).unwrap().alpha, 0.0);
    cursor.resume(7);
    assert_eq!(cursor.frame(280.0).unwrap().alpha, 1.0);
}

#[test]
fn capture_does_not_refresh_the_idle_deadline() {
    let mut cursor = Motion::default();
    cursor.target(10.0, 10.0, 0.0);
    cursor.suspend(7);
    cursor.resume(7);
    assert_eq!(cursor.frame(1180.0).unwrap().alpha, 0.0);
}

#[test]
fn cocoa_coordinates_preserve_negative_display_origins_and_points() {
    assert_eq!(cocoa_origin(-1400.0, -120.0, 900.0, 42.0), (-1400.0, 978.0));
    assert_eq!(cocoa_origin(320.0, 180.0, 900.0, 42.0), (320.0, 678.0));
}

#[test]
fn next_delay_parks_when_idle_or_suspended_and_sleeps_through_stationary_hold() {
    use std::time::Duration;

    let mut cursor = Motion::default();
    assert_eq!(cursor.next_delay(0.0), None);

    // First target starts at the destination, so it sleeps directly to the fade start.
    cursor.target(100.0, 100.0, 0.0);
    assert_eq!(cursor.next_delay(0.0), Some(Duration::from_millis(1000)));

    // Retargeting to a different point glides at ~60 Hz until GLIDE_MS, then sleeps to IDLE_MS.
    cursor.target(200.0, 100.0, 10.0);
    let glide_delay = cursor.next_delay(50.0).unwrap();
    assert!(glide_delay <= Duration::from_millis(17));
    assert_eq!(cursor.next_delay(190.0), Some(Duration::from_millis(820)));

    // During fade-out it ticks at ~60 Hz, then parks indefinitely once faded out.
    let fade_delay = cursor.next_delay(1050.0).unwrap();
    assert!(fade_delay <= Duration::from_millis(17));
    assert_eq!(cursor.next_delay(1190.0), None);

    // Suspended during capture parks immediately until resumed.
    cursor.target(300.0, 100.0, 2000.0);
    cursor.suspend(1);
    assert_eq!(cursor.next_delay(2050.0), None);
    cursor.resume(1);
    assert!(cursor.next_delay(2050.0).is_some());
}
