//! Readers of the app handle's params.

use super::exec::CallAuthority;
use crate::params::{AppsGetParams, AppsReleaseParams};

/// The app a handle is asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppRequest {
    pub name: String,
    pub window: Option<String>,
    pub authority: CallAuthority,
}

#[must_use]
pub fn read_apps_get(params: AppsGetParams) -> AppRequest {
    let AppsGetParams {
        name,
        window,
        call_id,
        run_generation,
    } = params;
    AppRequest {
        name,
        window,
        authority: CallAuthority {
            call_id,
            run_generation,
        },
    }
}

/// The call whose handle is given back.
#[must_use]
pub fn read_apps_release(params: AppsReleaseParams) -> String {
    let AppsReleaseParams { call_id } = params;
    call_id
}
