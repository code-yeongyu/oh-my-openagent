use super::super::seal::SealKey;

/// RFC 4231, test case 1, with the key padded to 32 bytes, which HMAC pads with zeros anyway.
#[test]
fn a_seal_is_hmac_sha256() {
    let key = format!("{}{}", "0b".repeat(20), "00".repeat(12));
    let key = SealKey::parse(&key).expect("a key");
    let seal = "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7";
    assert!(key.made(seal, b"Hi There"));
    assert!(!key.made(seal, b"Hi there"));
}

#[cfg(unix)]
#[test]
fn a_file_of_somebody_else_is_refused_however_private_it_is() {
    use super::os::judge;
    use omo_computer_core::results::ConsentFault;
    assert_eq!(judge(true, true, 0o100_600), None);
    assert_eq!(
        judge(true, false, 0o100_600),
        Some(ConsentFault::ForeignOwner)
    );
}

/// What is no 32 bytes in hex. Each is made of `hex`, which starts with 0 and ends in 00, so that a
/// check that reads on would come to the very same bytes.
fn no_hex(hex: &str) -> [(&'static str, String); 7] {
    assert!(hex.starts_with('0') && hex.ends_with("00"));
    [
        ("empty", String::new()),
        ("62 digits", hex[..62].to_owned()),
        ("63 digits", hex[..63].to_owned()),
        ("65 digits", format!("{hex}0")),
        ("66 digits", format!("{hex}00")),
        ("a sign", format!("+{}", &hex[1..])),
        ("no digit", format!("g{}", &hex[1..])),
    ]
}

const HANDED: &str = include_str!("../../../fixtures/consent-files.json");

fn key() -> String {
    let handed: serde_json::Value = serde_json::from_str(HANDED).expect("fixture");
    handed["key"].as_str().expect("key").to_owned()
}

#[test]
fn a_seal_that_is_not_64_hex_digits_was_made_with_no_key() {
    let key = SealKey::parse(&key()).expect("a key");
    let seal = "0c408de794565a6ecd3d746152bb221f5090ac2f039f80a2201d6f2464cc3e00";
    assert!(key.made(seal, b"body 1508"));
    for (what, seal) in no_hex(seal) {
        assert!(!key.made(&seal, b"body 1508"), "{what}");
    }
}

/// Without a key nothing tells the host's file from a forged one, however perfect it is.
#[cfg(unix)]
#[test]
fn a_perfect_file_is_refused_when_the_key_is_missing_or_unreadable() {
    use std::os::unix::fs::PermissionsExt;

    use omo_computer_core::results::ConsentFault;

    use super::{ConsentFile, ConsentSource};

    let handed: serde_json::Value = serde_json::from_str(HANDED).expect("fixture");
    let dir = tempfile::tempdir().expect("directory");
    let path = dir.path().join("consent.json");
    let text = handed["files"]["allowed"].as_str().expect("file");
    std::fs::write(&path, text).expect("written");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).expect("mode");

    let read = |key: Option<&str>| ConsentFile::new(path.clone(), key).read();
    let key = key();
    assert!(read(Some(&key)).is_ok(), "the file itself is fine");
    assert_eq!(read(None), Err(ConsentFault::Tampered), "no key");
    for (what, key) in no_hex(&key) {
        assert_eq!(read(Some(&key)), Err(ConsentFault::Tampered), "{what}");
    }
}
