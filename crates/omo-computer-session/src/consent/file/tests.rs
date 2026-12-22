use super::super::seal::SealKey;

/// RFC 4231, test case 1, with the key padded to 32 bytes, which HMAC pads with zeros anyway.
#[test]
fn a_seal_is_hmac_sha256() {
    let key = format!("{}{}", "0b".repeat(20), "00".repeat(12));
    let key = SealKey::parse(&key).expect("a key");
    let seal = "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7";
    assert!(key.made(seal, b"Hi There"));
    assert!(!key.made(seal, b"Hi there"));
    assert!(!key.made(&seal[..62], b"Hi There"));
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
