### Fixed

- A device whose memory recovery ended read-only no longer sends anything to the sync account and no longer turns memory sync on; running `omo sync recover` again on that same device now finishes the recovery instead of refusing it as already part of the account (#15423).
