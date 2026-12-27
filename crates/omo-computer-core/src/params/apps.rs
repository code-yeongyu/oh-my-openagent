//! Params of the app handle: `apps.get` gives one out, `apps.release` takes it back.

params! {
    /// `apps.get`: an app by its exact name or app key.
    AppsGetParams {
        name: String;
        /// The window to use when several fit: the `id` of a candidate.
        window: String,
        call_id: String,
        /// The turn the handle belongs to. A call from another turn ends every earlier handle.
        run_generation: u64,
    }
}
params! {
    /// `apps.release`: gives back what the `apps.get` call `callId` took. Its caller never got the reply.
    AppsReleaseParams { call_id: String; }
}
