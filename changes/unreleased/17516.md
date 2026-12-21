### Fixes

- Config migration lock release now requires the mutation guard, uses a per-acquisition lock nonce, and moves candidate files to a unique tombstone before verifying identity so a late release cannot unlink another holder's lock.
