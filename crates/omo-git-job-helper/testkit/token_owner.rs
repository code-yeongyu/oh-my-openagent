//! Test-only owner and default DACL for the restricted launcher token (design section 14; #16921).
//!
//! An elevated token is owned by Administrators and its default DACL grants only Administrators and SYSTEM.
//! `CreateRestrictedToken` keeps both while it turns Administrators into deny-only, so a process under the copy
//! cannot open its own process object. One that needs a console host of its own (a member the helper spawns with
//! `CREATE_NO_WINDOW`) then dies with STATUS_DLL_INIT_FAILED (0xC0000142) before its first instruction. A real
//! standard token owns itself: its owner is the user and its default DACL grants the user and SYSTEM.
#![allow(
    dead_code,
    reason = "the launcher image and the test binaries use different subsets"
)]

use windows_sys::Win32::Foundation::{GENERIC_ALL, HANDLE};
use windows_sys::Win32::Security::{
    AddAccessAllowedAce, GetTokenInformation, InitializeAcl, SetTokenInformation, TokenDefaultDacl,
    TokenOwner, TokenUser, WinLocalSystemSid, ACL_REVISION, TOKEN_DEFAULT_DACL, TOKEN_OWNER,
    TOKEN_USER,
};

use super::token::well_known;
use super::win::{as_void, last_error};

const BUFFER_BYTES: u32 = 512;

/// Makes `token` owned by its own user, with a default DACL granting that user and SYSTEM.
pub fn own_as_user(token: HANDLE) -> Result<(), String> {
    let mut user_buffer = [0u64; 64];
    let mut returned = 0u32;
    // SAFETY: `user_buffer` is BUFFER_BYTES aligned bytes, enough for TOKEN_USER plus its SID.
    let ok = unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            user_buffer.as_mut_ptr().cast(),
            BUFFER_BYTES,
            &mut returned,
        )
    };
    if ok == 0 {
        return Err(format!("user {}", last_error()));
    }
    // SAFETY: on success the buffer starts with a TOKEN_USER whose SID lives in the same buffer.
    let user = unsafe { (*user_buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid };
    let owner = TOKEN_OWNER { Owner: user };
    let owner_size = u32::try_from(std::mem::size_of::<TOKEN_OWNER>()).unwrap_or(0);
    // SAFETY: `owner` points into `user_buffer`, which outlives the call; a token's own user is a valid owner.
    if unsafe { SetTokenInformation(token, TokenOwner, as_void(&owner), owner_size) } == 0 {
        return Err(format!("owner {}", last_error()));
    }
    let mut system = well_known(WinLocalSystemSid).map_err(|code| format!("system-sid {code}"))?;
    let mut acl = [0u64; 64];
    let acl_ptr = acl.as_mut_ptr().cast();
    // SAFETY: `acl` is BUFFER_BYTES aligned, writable bytes; the header and two ACEs need well under that.
    let built = unsafe {
        InitializeAcl(acl_ptr, BUFFER_BYTES, ACL_REVISION) != 0
            && AddAccessAllowedAce(acl_ptr, ACL_REVISION, GENERIC_ALL, user) != 0
            && AddAccessAllowedAce(
                acl_ptr,
                ACL_REVISION,
                GENERIC_ALL,
                system.as_mut_ptr().cast(),
            ) != 0
    };
    if !built {
        return Err(format!("dacl {}", last_error()));
    }
    let dacl = TOKEN_DEFAULT_DACL {
        DefaultDacl: acl_ptr,
    };
    let dacl_size = u32::try_from(std::mem::size_of::<TOKEN_DEFAULT_DACL>()).unwrap_or(0);
    // SAFETY: `dacl` points at `acl`, which outlives the call; the system copies the ACL into the token.
    if unsafe { SetTokenInformation(token, TokenDefaultDacl, as_void(&dacl), dacl_size) } == 0 {
        return Err(format!("default-dacl {}", last_error()));
    }
    Ok(())
}
