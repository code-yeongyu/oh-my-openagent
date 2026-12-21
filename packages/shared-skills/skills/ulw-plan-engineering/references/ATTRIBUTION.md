# ATTRIBUTION / NOTICE

The `ulw-plan-engineering` skill (part of `@oh-my-opencode/shared-skills`) is authored by the oh-my-openagent project as a profile of its own `ulw-plan` workflow. Its engineering discipline ADAPTS ideas and structure from a third-party, MIT-licensed skill collection, credited below. No third-party file is vendored wholesale; the material was rewritten to fit the ulw-plan planning engine, its gates, its plan format and its harness-neutral wording.

---

## Matt Pocock - "skills" (mattpocock/skills)

- Source: https://github.com/mattpocock/skills
- Pinned upstream commit: `8497ce434abe59d36dc159ef47d46b4f84912c4f`
- License: MIT (the repository's `LICENSE`), reproduced below.

**What is adapted, and where:**

| Upstream skill | Adapted into |
| --- | --- |
| `productivity/grilling`, `productivity/grill-me`, `engineering/grill-with-docs` | `references/grilling.md` (design-tree interview, frontier, recommended answer per question, facts-vs-decisions rule) |
| `engineering/domain-modeling` | `references/domain-modeling.md` (glossary challenge, canonical terms, scenario stress tests, the three ADR tests, GLOSSARY / docs/adr layout) |
| `engineering/codebase-design` | `references/interface-adr-templates.md` (module / interface / seam / depth vocabulary, deletion test, testability principles) |
| `engineering/to-spec` | `references/spec-template.md` (synthesis-not-interview spec, no paths in the spec body) |
| `engineering/to-tickets`, `engineering/implement-spec` | `references/vertical-slicing.md` (tracer-bullet slices, blocking edges, expand-contract for wide refactors) |
| `engineering/tdd` | `references/tdd-contract.md` (red before green, one slice at a time, seams, anti-pattern list) |
| `engineering/code-review` | `references/review-checklist.md` (two-axis idea generalised into the 14-dimension checklist; separate axes never reranked) |
| `productivity/handoff`, `productivity/writing-for-agents` | `references/handoff-contract.md`, `references/ledger-format.md` (handoff that references artifacts instead of duplicating them; lean, progressively loaded skill text) |

Not adapted: `setup-matt-pocock-skills`, `ask-matt`, `wizard`, `pr`, `retro`, `triage`, `prototype`, `research`, `wayfinder`, `diagnosing-bugs`, `improve-codebase-architecture`, `teach`, `wait-what`, `to-questionnaire` (OmO has its own equivalents or they are out of this profile's scope).

```
MIT License

Copyright (c) 2026 Matt Pocock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
