# TDD contract

Adapted from the `tdd` skill (see ATTRIBUTION.md), aligned with the repository's `programming` skill (`references/testing/README.md`, the four-question authoring gate, the junk-test classes). The worker loads `programming`; this page is what the PLAN promises and what the worker brief carries.

## The loop, per testable slice

- **RED**: write the behavioural test first, at the agreed seam, through the public interface. Run it. It must FAIL, and fail for the expected reason (the assertion about the missing behaviour, not a compile error or a typo). Record the failing output as RED evidence.
- **GREEN**: write only enough implementation to pass it. No anticipation of later slices.
- **REFACTOR**: with the test green, improve structure; the test does not change unless behaviour did.

One slice -> one RED test -> one minimal implementation -> repeat. Never all tests first (horizontal slicing of tests verifies imagined behaviour).

## What the plan records

Every slice todo carries `Testing strategy:` opening with `tdd` or `non-unit`; the executor keys the evidence rule on it.

- `tdd` (a testable behaviour at a code seam): in `## Verification strategy`, `Test decision: TDD` (per ulw-plan's field) plus the RED-evidence rule; in the todo's `Engineering contract:` block, the `TDD:` line naming the RED test, the reason it fails before the change, and the evidence path (see vertical-slicing.md).
- `non-unit` (the change classes in the table below): the `Engineering contract:` block carries a `Verification:` line with the exact command and the binary observable. No RED is demanded, because these checks may legitimately pass before and after the change; the evidence is the command's output meeting the observable.

A slice with both a unit-testable behaviour and infrastructure takes `tdd` and lists the non-unit command as an additional contract line.

## Public-behaviour tests only

A good test reads like a specification and survives refactors. Expected values come from an independent source (a worked example, the spec, a known-good literal), never recomputed the way the code does it.

Banned (the plan must not ask for them, the reviewer rejects them, the worker refuses them):
- tests that mirror the implementation (mock-call assertions, private-method tests, pinned constants)
- pre-passing tests with no explanation (a test that is green before the change proves nothing about it; if it is intentional, the todo says why)
- brittle tests (format, ordering, whitespace, wall clock, sleeps)
- inflated coverage (a test per line instead of a test per behaviour)
- disabling, skipping or deleting a failing test to go green
- claiming a test ran without its output

## Non-unit alternatives (infra, docs, config, migrations)

| Change class | Verification the slice names instead of a unit test |
| --- | --- |
| Helm / Kustomize / manifests | `helm template` or `kustomize build` render + schema validation (kubeconform / kubectl --dry-run=server) + a policy test (OPA / Kyverno / conftest) for the rule the slice adds |
| Infrastructure as code | plan / diff output reviewed against the expected resource set; a dry run; a policy test |
| Database migration | migration rehearsal on a copy; forward and backward run; a contract test that old and new code both read the intermediate schema (expand - migrate - contract) |
| API / event contract | consumer-driven contract tests on both sides; a compatibility matrix for the versions in flight |
| Configuration | a parsed-config dump compared with the expected values; a startup smoke in the target mode |
| Documentation | a build of the docs; link check; the described command actually run once |
| Cross-repo change | the dependency graph's ordering rehearsed; each consumer's contract test against the new producer version |

The todo names the exact command and the binary observable that decides PASS / FAIL, as ulw-plan's QA scenario line requires.
