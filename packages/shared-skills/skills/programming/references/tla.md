# Model-checking order with TLA-ts

`npx tla` runs every order of a small model's steps and returns the shortest order that breaks a rule. In shipped code it found two callers both told they retired a session first, a close landing before the last queued item, a cancel during the final save, and a restart reporting synced before it pulled.

Model code where a second caller or event can land between two steps of one operation. Skip code with one caller and no awaited gap: a pass there proves nothing.

## Write the model

One file, `specs/tla/<behavior>.tla.ts`, 30-150 lines, importing nothing. Top-level `let`s are the state. An exported function is one step: its guard is an early return, and each parameter takes every value of its type, so use a union of literals. An exported function with no parameters that returns a boolean is a rule checked in every state.

```ts
// Two callers retire one session: each reads "retired already?", then records under a lock.
type Caller = "a" | "b"
let retired = false
let phase = { a: 0, b: 0 }
let sawRetired = { a: false, b: false }
let firstReplies = 0

export function read(id: Caller) {
  if (phase[id] !== 0) return
  sawRetired[id] = retired
  phase[id] = 1
}

export function record(id: Caller) {
  if (phase[id] !== 1) return
  retired = true
  if (!sawRetired[id]) firstReplies++
  phase[id] = 2
}

export const oneFirstReply = () => firstReplies <= 1
```

The checker answers `read("a")`, `read("b")`, `record("a")`, `record("b")`: both callers are told they were first. Moving the read into `record` makes it pass.

- **A step is what runs uninterrupted.** JS, TS and Python asyncio: the code between two awaits (an `async` function exported whole runs as ONE step and hides the race). Go and threads: one access to shared state unless a lock covers more. Rust: one critical section, or one stretch between awaits.
- Name the real function each step stands for in a comment. Bound every counter and queue: a `number` only tries -3 to 3.
- Value ranges and limits change between versions: read `https://tla-ts.com/docs/types-and-bounds.md` and `https://tla-ts.com/docs/limits.md`, do not recall them.

## Run

`npx tla specs/tla/<behavior>.tla.ts -noTE` on Node 24+. Exit 0 with "No error has been found" is a pass; exit 12 prints the failing order. A parse error, an unsupported construct or an unfinished search is not a pass.

## A model must fail first

- **Bug**: model the code as it is. The counterexample is a hypothesis: force that order in a test on the real path and watch it fail. Fix the code, make the same change in the model, and both go green.
- **New code**: drop one guard from the model, see the checker catch it, restore it.
- **Refactor**: model the current behavior before the first edit and keep that model green across the change: that is the proof the behavior survived. A counterexample that appears only after your edit is your regression. One in the code as you found it was already there: fix it in the same change, with its failing test.
- **NEVER weaken a rule, narrow a type or add a constraint to get a pass.**

## Keep it

Where the repository has `specs/tla/manifest.json`, register the model with the source globs it stands for. CI reruns it on every pull request and flags a change to those sources that leaves the model untouched.

## Report

The command, the states explored, each rule, and what the model leaves out.
