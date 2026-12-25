# Post-quantum hybrid flights: decision record

Status: deferred. Date: 2026-12-13. Scope: Wave 6 CLI extensions evaluation.

## Decision

Hybrid post-quantum flights (ML-KEM) are not implemented in this wave.
No PQ key exchange code, flight shape, or wire constant lands here.

## Rationale

- Legal gate first (plan section 6, R1): doriterm is AGPL-3.0-only and
  this plugin is SUL-1.0. Wire constants or flight shapes copied from
  doriterm code would contaminate the shipped work. A clean-room PQ
  transport needs the recorded legal review and provenance note before
  any code, and that review has not happened.
- No constants from code: only facts taken from public documentation
  may be treated as spec facts, and each such constant needs its source
  recorded. No PQ flight constant has been recorded that way, so there
  is nothing safe to implement against yet.
- No library choice: picking an ML-KEM library is a real decision
  (maintained, audited, license-clean, fits the mesh transport). An
  ad hoc or unvetted choice would be worse than deferring. Hand-rolled
  cryptographic exchange code is not an option.
- Binary-first transport: mesh pairing and transport stay delegated to
  the stock doriface-host binary as an external process. Our code does
  not implement the underlying flights, so there is no PQ surface in
  our process to add right now; the host binary owns that layer.

## Revisit trigger

Revisit when all three hold: the legal gate passes with provenance
recorded, a license-clean ML-KEM library is selected, and the mesh
transport decision moves beyond binary-first delegation. Until then,
revisit at the Wave 6 exit review and keep this deferral in force.
