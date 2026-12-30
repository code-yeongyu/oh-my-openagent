
# Frontend Design Router

This file routes a UI request to the right reference files in this directory, gates the work on a `DESIGN.md`, and hands verification to `/visual-qa`. The reference files carry the design rules; this file decides which to open. The flow and the build rules (brief, draft guard, subtraction) live in the skill's `SKILL.md`; nothing here replaces them.

## The bar

Restraint with a visible hierarchy. The brief's primary action is the one prominent control, priority-1 content is where the eye lands first, and every element has a job the user would miss. A screen that is quiet, correct, and holds that hierarchy at 390 and 1440 in both themes is finished. Surface ambition (dimensional material, atmosphere, a signature moment) is a deliverable only when the brief asks for it: a named brand, "premium", "glossy", "make it stunning", a marketing page. Internal tools, dashboards, admin screens, reports, and figures ship on `taste-skill.md` and get no ambience by default. When the brief IS expressive, the failure flips: a rich reference flattened into a generic token set is the defect, and the notes under "Expressive briefs" apply.

## Two layers, one from each

- **Layer A, taste skills (2 files: `taste-skill.md` and `taste-copywriting.md`):** how to execute and write UI copy. Direction, spacing, motion discipline, anti-slop guardrails, plain factual copy, and responsive verification.
- **Layer B, design systems (153 brand & style files):** what it looks like. Concrete colour, type, and component tokens for named brands (`apple`, `stripe`, `linear.app`, `openai`, `github`, `aside`, …) and aesthetic archetypes (`minimal`, `editorial`, `brutalism`, `warm-editorial`, `trading-terminal`, `premium`, …).

`_INDEX.md` lists all 156 Layer 0/A/B references with mood-to-system mappings and stacking rules; read it when routing is not obvious. Most non-trivial tasks load `taste-skill.md` plus one Layer B design system (and `taste-copywriting.md` whenever copy is authored or revised). For a brand or style outside the bundled set, combine `dribbble.md` + `lazyweb.md` or check the upstream nexu-io/open-design library (https://github.com/nexu-io/open-design); this file keeps routing discipline, the `DESIGN.md` gate, and execution quality.

## Phase 0: Design System Gate (before routing, before any UI code)

Look for `DESIGN.md`, `design-system.md`, or `design-tokens.md` at the project root, then `docs/`, then `src/`.

**It exists: read all of it and follow it.** Every colour, font size, spacing value, and component pattern you produce references a token from it. A token you need and cannot find is added to `DESIGN.md` first, then used. Never introduce raw hex codes, arbitrary px values, or an ad-hoc component that bypasses the system. A layout or structure change is not covered by the existing file: it gets a `Layout:` line (`SKILL.md` Brief step) before the code.

**It does not exist: read `design-system-architecture.md` for the structure, then take the branch:**

1. **Greenfield, no concrete reference.** Research is a build step with named deliverables, not exploration to budget: run the lanes in parallel and open `DESIGN.md` with `## 0. Research Log`, one line per lane. A lane with no line did not run; skip a lane only when its tool or network is unavailable, and name the skip there.
   - *Embedded references:* shortlist 2-3 plausible Layer B candidates from `_INDEX.md`, then read `taste-skill.md` and ONE Layer B reference in full, every line (they are 200-500 lines; a sliced read produces the flattened token set this gate exists to prevent). Log the shortlist, the pick, and why.
   - *Dribbble real-world visual inspiration:* read `dribbble.md` FIRST, query by product category + aesthetic mood, open and visually inspect 3-5 top shots via the `browser` skill (never judge from titles alone), and extract concrete visual principles (hierarchy, whitespace rhythm, color balance, surface elevation, card proportions, typography contrast) into `DESIGN.md` tokens — filtering out non-functional eye-candy and never copying proprietary assets.
   - *Lazyweb real-product screens:* read `lazyweb.md` FIRST and run its recipe verbatim; it mints its own anonymous token, so never improvise curl calls against the host. Log the queries, how many screens you actually viewed, and the layout grammar taken, never pixel copies. When the harness has the user's own Mobbin MCP connected, run its `search_screens`, `search_flows`, or `search_sections` in this lane too; never reach Mobbin any other way (`component-catalogs.md` section 2). For every reference keep the product name and URL, write what you saw apart from what you recommend, and treat a recurring pattern as a convention, not proof. If the findings lean on one product, widen the set before you build.
   - *StyleGallery:* read `stylegallery.md`, fetch the pattern whose primary spatial problem matches the screen, and write the `Layout:` line.
   - *Imagen concept drafts:* generate 2-3 drafts, each seeded with the loaded Layer A + Layer B tokens (palette, type, material); pick the strongest and treat it as the reference-fidelity contract. Log the paths and the pick.
   Synthesize the lanes into `DESIGN.md`. Sources are material, not mood labels: extract tokens, layout grammar, component anatomy, interaction states, motion, and taste decisions, then recombine them into project-specific primitives. Inventory the content blocks and give each a job (hook, explain, prove, compare, convert, navigate, retain), then order sections by the visitor's decision path, not by visual symmetry. Never freestyle past the selected references; never copy logos, trademarked assets, or brand-specific copy.
2. **Concrete reference supplied.** For a static image (screenshot, mockup, Figma export, Stitch or imagen output), inspect the image directly and extract its exact tokens, layout geometry, copy, spacing, states, and responsive intent into `DESIGN.md`; for a live site, run `clone-from-url.md`. Then implement reusable primitives against that contract. `/visual-qa` reference-fidelity mode is the finish: pixel comparison plus proof that the code is an extensible design system, not a screenshot-matched one-off.
3. **Existing UI with implicit patterns or components.** Extract the colours, typography, spacing, primitives, states, and motion already in use into `DESIGN.md` before changing UI code.
4. **Existing UI with no reusable component layer.** STOP and ask one focused question: preserve the current look with copy-nearby styling, or extract `DESIGN.md` plus reusable components first? Do not silently choose the cheaper path or the larger refactor. With copy-nearby styling the brief and the `Layout:` line live in the change description.

**Small-change rule.** A small change (the `SKILL.md` router's first row: a fix, a new control, a restyled component, a copy or spacing change) on a surface with no `DESIGN.md` copies the nearest styled sibling: no extraction, no question, with the brief and any `Layout:` line in the change description. Branches 3 and 4 apply to a new screen or flow. When there is no styled sibling to copy, it is not a small change: take branch 3 or 4.

**Primitive Showcase Gate.** No product screen until `DESIGN.md` section 5 names the reusable primitives and their states, and each primitive plus required state passes mobile/tablet/desktop visual QA in a component showcase or equivalent state harness. Skipping it ships ad-hoc-styled screens and re-enters the redesign loop.

### Expressive briefs (only when the brief asks for surface ambition)

- Commit a direction in 1-2 sentences BEFORE extracting tokens: the atmosphere, the signature material, the colour story, the one moment a visitor remembers. Sketch 2-3 genuinely different directions and pick the one you can defend with the loaded reference; do not average them, the average is the generic default.
- The reference's distinctive material survives extraction, each decision naming its source: the actual elevation recipe (the layers that make a surface read as glass, not a single blur), a multi-stop perceptual colour ramp (not one hex at varied opacity), the explicit display/body/mono choices, one signature interaction. If your `DESIGN.md` could describe any generic dark SaaS, you flattened the reference; go back.
- Before QA, grep the shipped styles: `Inter` where a display face was declared, a lone `backdrop-filter: blur` on "glass", or one brand hex reused everywhere means you regressed to priors. Fix it before declaring done.

## Phase 0.5: React Dev Tooling Gate (React projects)

If `react` is in `package.json`, three dev-only tools are installed before any UI implementation, a small change included; the user opts out, not in. Grep the entry file (`app/layout.tsx`, `pages/_document.tsx`, `src/main.tsx`, `src/index.tsx`, `app/root.tsx`) for `react-grab` and `react-scan`, and `package.json` plus the skills directory for `react-doctor`.

Missing: run from the project root, then read `react-dev-tooling-skill.md` for per-framework manual snippets, the `*_DISABLE_REACT_DEVTOOLS` flag pattern, and the production-leak check.

```bash
npx grab@latest init                    # react-grab: UI element -> AI source context
npx react-doctor@latest install         # react-doctor: agent-skill install + static scan
npx react-scan@latest init              # react-scan: render highlighter
```

Present: open the entry file and confirm each tool sits behind `NODE_ENV === 'development'` or `import.meta.env.DEV`; fix the gate before proceeding. Skip only when the project is not React, the user said "no extra dev dependencies", or it is a React library with no entry file (react-doctor's static scan still applies).

## Routing: pick the design system and operating references

Run in order and stack matching mechanics/research files onto `taste-skill.md` + one Layer B design system.

1. **The user named a brand or site** ("make it look like Linear", "Stripe-style buttons", "Aside-style browser agent", a screenshot of a known brand site). Find it under Layer B in `_INDEX.md`, load `<brand>.md` as the token source of truth, and pair it with `taste-skill.md` for execution discipline. A brand not in the index: fall through to step 2 plus `dribbble.md` / `lazyweb.md`.
2. **Ambition, then mood.** Operational (internal tool, dashboard, admin, report, "just make it usable") is the default and takes `taste-skill.md` plus one operational Layer B system (`default.md`, `shadcn.md`, `dashboard.md`, `linear.app.md`, `vercel.md`, or a shortlisted fit from `_INDEX.md`). Expressive only when the brief says so — then map the words to a Layer B style system + optional operating reference:

   | The brief says | Load (with `taste-skill.md`) |
   |---|---|
   | "minimal", "clean", "Notion-like", "Linear-like", "editorial", "boring is good" | `minimal.md`, `clean.md`, `editorial.md`, `warm-editorial.md`, `notion.md`, or `linear.app.md` |
   | "brutalist", "raw", "Swiss", "experimental", "industrial", "anti-design", "unstyled" | `brutalism.md`, `neobrutalism.md`, `nike.md`, or `bugatti.md` |
   | "premium", "luxury", "calm", "elegant", "spa", "boutique", "glossy", "glassy", "liquid glass", "startup-grade", "make it beautiful" | `premium.md`, `luxury.md`, `elegant.md`, `refined.md`, `glassmorphism.md`, or a high-craft brand (`supabase.md`, `linear.app.md`, `vercel.md`, `stripe.md`) |
   | "Awwwards-level", "wow factor", "magnetic", "scroll-triggered", "cinematic", "make it crazy" | `dramatic.md`, `expressive.md`, `storytelling.md`, or `runwayml.md` + `ambience-skill.md` + `dribbble.md` |
3. **Redesign of existing UI** ("fix the design", "this looks bad", "improve the UI", "the spacing is off", an existing screenshot or codebase with a request for visual upgrades). Run `grounding.md` and audit first, then upgrade with `taste-skill.md` (stack a Layer B system and `dribbble.md` if the user wants a fresh visual direction). Fix the before/after cases and capture `before` (`SKILL.md` Brief step) before the first edit. A marketing or landing page also gets a research report before the first edit: gather 3 or more shipped/high-craft examples from the same category (the Dribbble + Lazyweb lanes, the user's Mobbin MCP, or the hero, one content section, and the footer of sites the user admires), then write four parts into the change description (the PR body, or the reply to the user when there is no PR): where the current page reads generic, element by element; the patterns the strongest examples share, each with its product and URL; the direction in one sentence; every change with its reason. When the user is in the loop, show the report and build after they approve it.
4. **Copywriting or microcopy** (hero claims, product descriptions, button labels, errors, empty states, dashboard captions). Stack `taste-copywriting.md` alongside `taste-skill.md`.
5. **Visual inspiration, infographics, diagrams, or mood calibration.** Add `dribbble.md` (browse and visually inspect 3-5 top shots via `browser` skill) alongside `lazyweb.md` and `_INDEX.md`.
6. **App shell, not a scroll-the-page site** (dashboard, settings, inbox, list-detail, split panes, fixed sidebar + scrolling body), or a layout that breaks when content gets long, empty, or unbroken. Add `layout-skill.md` (scroll ownership, the two silently-failing CSS contracts, named primitives, container-vs-viewport, content stress) and fetch the pattern through `stylegallery.md`. Skip for a pure scroll-the-document marketing page.
7. **Interaction or motion** (micro-interactions, transitions, gestures, hover/press/focus feedback, loading/success/error morphs, "make it feel alive"). Add `interaction-skill.md`: nearest beui.dev pattern, real source through its curl recipe, mechanism adapted to `DESIGN.md`.
8. **Ambience, when the brief asks** (animated, shader, particle, or grid background; split, blur, shimmer, typewriter, count-up, scramble, or marquee text; scroll chapters; spotlight, tilt, glare, or glowing-border cards). Add `ambience-skill.md`: nearest react-bits pattern, real source, retrofit checklist. One atmosphere per hero; cursor effects stay quarantined to expressive marketing briefs that explicitly ask for them.

### Stacking

- Pick **one** Layer B design system at a time as the token source of truth (never average two conflicting palettes or type scales).
- `taste-skill.md` is the execution baseline; `taste-copywriting.md` stacks whenever writing or refining copy.
- `layout-skill.md`, `interaction-skill.md`, `ambience-skill.md`, `dribbble.md`, `lazyweb.md`, `stylegallery.md`, and `component-catalogs.md` stack freely: mechanics or research, never conflicting token systems.
- Layer B is orthogonal to Layer A: any design system with `taste-skill.md`. Layer B supplies the tokens; Layer A drives the execution.

## Execution checklist after routing

1. `DESIGN.md` was read or created in Phase 0 (or, under the small-change rule, the styled sibling was copied); the screen brief (`SKILL.md`) is written.
2. Verify dependencies in `package.json`; never assume `framer-motion`, `gsap`, `lucide-react`, or `tailwindcss` (and which version). If missing, output the install command first.
3. Tailwind version lock: v4 uses `@tailwindcss/postcss` or the Vite plugin, never `tailwindcss` in `postcss.config.js`; v3 uses different config syntax. Pick from what is installed.
4. Full-height heroes use `min-h-[100dvh]`, never `h-screen` (iOS Safari jumps).
5. Next.js: motion, state, and portals live in a `'use client'` leaf, never at the page level.
6. Match the project's existing patterns FIRST: CSS Modules stay CSS Modules, styled-components stay styled-components. The references guide style, not infrastructure.
7. Every token traces to `DESIGN.md`; a pattern used 2+ times is documented back into section 5.
8. The draft guard and `check-draft-guard.ts` (`SKILL.md`) are clean before Phase Final.
9. State which files you loaded and why in one sentence. If the user pushes back on a routing choice, switch references; if the request is unclear after two reads, ask one focused question before loading anything.

## Anti-patterns

- Loading nothing and freestyling: purple-blue gradients, rounded-2xl everywhere, three feature cards, Inter, lorem ipsum. The references exist to prevent this.
- Ignoring the named brand: "Linear-style" that does not match Linear's purple, tight spacing, and mono accents is a routing failure.
- Applying a Layer B verbatim to a project that is not that brand: extract the tokens, apply them to the project's content, never copy logos or trademarked imagery.
- Judging Dribbble or Lazyweb references from titles alone without opening and visually inspecting the rendered screenshots.
- `as any` or `@ts-ignore` to make a borrowed component fit: adapt it cleanly.
- Coloured edge bars and accent outlines: the `SKILL.md` draft guard carries the rule, the replacements, and the lint.

## Phase Final: Design QA (after implementation)

The verification authority is `/visual-qa`, not a checklist here. Run it with the screen brief, the `Layout:` line, the required-content list, and, for a changed surface, the `before` set, so it judges the brief (B7), the layout contract (A12), required content (Pass A), and the before/after pair alongside its HIG checklist on its full capture matrix. Its loop is bounded (its Step 4 sets the budget); taste findings stop it and are recorded. A concrete reference or clone runs reference-fidelity mode.

For an expressive brief only, this skill adds the one judgment `/visual-qa` cannot make: a bug-free render that reads generic next to the loaded reference is not done. Raise the material layering, give the colour a real ramp, render the hero's focal object as a lit, dimensional thing (a generated bitmap or real light, shadow, and depth; never flat geometric primitives), and add the one signature moment, then re-check. An operational brief is done when `/visual-qa` passes within its budget and the brief holds.
