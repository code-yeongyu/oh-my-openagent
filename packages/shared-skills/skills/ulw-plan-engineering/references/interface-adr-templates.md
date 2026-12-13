# Interface contracts and ADRs

Vocabulary adapted from the `codebase-design` skill (see ATTRIBUTION.md): a **module** is anything with an interface and an implementation; its **interface** is everything a caller must know (types, invariants, ordering, error modes, configuration, performance); a **seam** is where that interface lives; a module is **deep** when much behaviour sits behind a small interface. Prefer the fewest seams, at the highest point that still lets the behaviour be tested without reaching inside.

## Design checks (Phase 5)

- Deep modules: can the interface lose a method or a parameter and hide more?
- Information hiding: does any caller know a decision (format, protocol, storage layout, policy) that should have one owner?
- Coupling and dependency direction: do dependencies point from the edge toward the domain; is anything two-way?
- Testability: accept dependencies, return results; is the interface the test surface?
- Seams: one adapter means a hypothetical seam; two means a real one. Existing seams before new ones.
- The deletion test: deleting the module should make complexity vanish, not reappear across callers.

## Interface contract (fill only the applicable fields)

```
#### <Module or interface name>
Responsibility: <the one decision it owns>
Inputs: <typed inputs, units, ranges>
Outputs: <typed outputs; what is returned vs written>
Invariants: <what is always true before/after; cross-field rules>
Failure behaviour: <each failure mode -> typed error / status / retry guidance>
Concurrency: <reentrancy, locking, ordering guarantees>
Idempotency: <what a repeat does; the key that makes it safe>
Ownership: <team / module that owns changes>
Observable behaviour: <logs, metrics, events, state visible from outside>
Testing strategy: <seam, test kind, what the tests prove>
```

## ADR (only for significant decisions)

```
# ADR-nnn: <Title>
Status: proposed | accepted | superseded by ADR-mmm
Context: <the forces; cite findings path:lines>
Decision: <one paragraph, active voice>
Alternatives: <each with why it lost>
Consequences: <what becomes easier, what becomes harder>
Risks: <what could prove this wrong, and the signal>
Reversibility: <how hard to undo; what data or contracts would be affected>
```

Proposed ADRs are ledger rows during planning and become repository files through plan todos (`docs/adr/` or the repo's existing location and numbering).
