//! The parity ledger (`parity/DEFERRED-LEGS.tsv`) records what this backend leaves to a later row.

#[test]
fn the_windows_recording_encoder_is_recorded_as_deferred_by_capture() {
    let ledger = include_str!("../../../../omo-computer-core/parity/DEFERRED-LEGS.tsv");
    let legs: Vec<Vec<&str>> = ledger
        .lines()
        .skip(1)
        .map(|line| line.split('\t').collect())
        .filter(|cells: &Vec<&str>| cells[0] == "K13")
        .collect();
    let [leg] = legs.as_slice() else {
        panic!("one recording leg, found {}", legs.len());
    };
    // Recorded by row 55 (Windows capture), owed to row 27 (session recording).
    assert_eq!(leg[2..4], ["55", "27"]);
}
