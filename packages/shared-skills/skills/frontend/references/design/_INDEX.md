# Frontend Design References — Index

All reference files live flat in this directory. Three layers:
- **Layer 0 — design system architecture** (1 file): the mandatory gate. Defines `DESIGN.md` structure, creation workflow, validation rules. Always loaded by Phase 0 when no design system exists.
- **Layer A — taste skills** (2 files): how to execute (`taste-skill.md`) and write plain factual UI copy (`taste-copywriting.md`).
- **Layer B — design systems** (153 files): what it should look like. Concrete brand and aesthetic archetype color/type/component tokens (152 from `nexu-io/open-design` + project-original `aside.md`).

**Phase 0 runs first** (check/create `DESIGN.md`), then most non-trivial tasks load **`taste-skill.md` + one Layer B design system** together (plus `taste-copywriting.md` when authoring or revising copy). See the routing flow in the sibling `README.md`. Specialized phases (visual inspiration on Dribbble, interaction and motion, app-shell layout, URL clones, real-product screen research) load the matching project-original operating reference — see the operating references section below.

---

## Layer 0 — Design System Architecture (1)

| File | Purpose | Load when |
|---|---|---|
| `design-system-architecture.md` | Defines the `DESIGN.md` structure — 8 sections plus a greenfield-only `## 0. Research Log` and a section 9 gap ledger after grounding (atmosphere, color tokens, typography scale, spacing system, components, motion, depth, accessibility constraints & accepted debt). Creation workflow for new and existing projects. Validation rules and memory management. | Phase 0 fires and no `DESIGN.md` exists in the project. Also load when extracting a design system from existing code. |

---

## Layer A — Taste Skills (2)

From [Leonxlnx/taste-skill](https://github.com/Leonxlnx/taste-skill) (v2.6.0).

| File | Purpose | Load when |
|---|---|---|
| `taste-skill.md` | Default frontend execution discipline across websites, landing pages, product pages, portfolios, and working web dashboards. Brief-specific art direction, 3-second opening clarity, distinct section cadence, anti-slop guardrails, and responsive verification. | Any frontend build, redesign, or visual polish task. Pairs with one Layer B design system. |
| `taste-copywriting.md` | Plain, factual website and interface copy: hero claims, product descriptions, navigation, button labels, forms, errors, empty states, and dashboard captions. Works independently or stacked on `taste-skill.md`. | Writing or editing UI copy, marketing headlines, CTAs, error messages, or dashboard summaries. |

### Layer A stacking rules

1. **`taste-skill.md` is the execution baseline** and stacks cleanly with any single Layer B design system.
2. **`taste-copywriting.md` stacks freely** on `taste-skill.md` (or runs standalone for copy-only edits).
3. **Operating references below (`dribbble.md`, `layout-skill.md`, `interaction-skill.md`, `ambience-skill.md`, `lazyweb.md`, `stylegallery.md`, `component-catalogs.md`, `clone-from-url.md`, `grounding.md`) stack freely** — they add research or mechanics, never conflicting token systems.

---

## Operating references — visual inspiration, interaction, layout, and research workflows (project-original)

Beyond the Layer 0/A/B library, the design ruleset carries project-original operating references for specialized phases. They stack on `taste-skill.md` + a Layer B design system; they never replace them, and they are not counted in the Layer 0/A/B totals above.

| File | Purpose | Load when |
|---|---|---|
| `dribbble.md` | Real-world visual direction and craft research on Dribbble (`dribbble.com/shots/popular`, `dribbble.com/search/<query>`): search by product category + aesthetic mood, open and visually inspect 3-5 top shots via `browser` skill (never judge from titles alone), extract concrete visual principles into `DESIGN.md` tokens, and filter out non-functional eye-candy. | Greenfield UI, visual polish, redesigns, infographics/diagrams/editorial layouts, dashboards, landing pages, or mood calibration. |
| `lazyweb.md` | Curl-only real-product screen research for shipped-product conventions and layout grammar. | Greenfield design research lanes or "what do shipped apps in this space look like?". |
| `stylegallery.md` | Curl-only lookup of named spatial pattern contracts: primary problem, constraints, scroll ownership, anti-patterns. | A concrete spatial problem needs a documented pattern, alongside `layout-skill.md` mechanics. |
| `layout-skill.md` | Layout mechanics: scroll ownership, the two silent CSS contracts, named primitives, content-stress matrix. Zero visual direction. | App shells, dashboards, split panes, or a layout that breaks under real content. |
| `interaction-skill.md` | Interaction mechanics anchored to the beui.dev catalog: find the nearest pattern, read its real source through the curl recipe, extract the mechanism (spring config, layout strategy, enter/exit order, reduced-motion path), and adapt it to `DESIGN.md` motion tokens. | Any work adding or changing interaction or motion — micro-interactions, animated components, transitions, gestures, hover/press/state feedback, loading/success/error morphs. |
| `ambience-skill.md` | Ambience mechanics anchored to the react-bits catalog: hero atmosphere and animated backgrounds, typographic reveals, scroll chapters, card surface effects. Find the nearest pattern in its intent map, read the source through the curl recipe, extract the mechanism, and run the retrofit checklist. | Only when the brief asks for a hero atmosphere, animated or shader background, text reveal, scroll storytelling, or spotlight / tilt / glare / glowing-border cards. |
| `grounding.md` | Guideline source read in full, persona and journey principles, ideal state, and the gap ledger in `DESIGN.md` section 9. | A new screen or flow, a redesign, or design-system creation or rework, before the brief. |
| `clone-from-url.md` | Runtime extraction workflow (browser + `getComputedStyle` + multi-viewport/state rule sweeps) for cloning a named site or familiar product surface. | A live site or URL is the visual reference, or a familiar product surface needs a real reference. |
| `component-catalogs.md` | Tone-to-catalog routing, an exploration procedure, and licence and terms gates for the component and motion catalogs beyond beui.dev and react-bits; charts. | The brief's tone or surface falls outside both anchors (AI-agent UI, charts, landing sections, brutalist or Tailwind-only builds), or an anchor has no nearest pattern. |
| `print-paged-media.md` | Page box, CSS fragmentation, atomic-block rules, and avoiding half-empty pages in headless-Chrome print/PDF pipelines. | PDF reports, print stylesheets, or printed decks. |
| `react-dev-tooling-skill.md` | Per-framework manual snippets and dev-only gating for `react-grab`, `react-scan`, and `react-doctor`. | React projects (Phase 0.5). |

---

## Layer B — Design Systems (153)

152 Layer B files are materialized from [nexu-io/open-design](https://github.com/nexu-io/open-design) (see `ATTRIBUTION.md`), based on [Google Stitch DESIGN.md format](https://stitch.withgoogle.com/docs/design-md/overview/), alongside project-original `aside.md`. Each file captures one brand's or aesthetic archetype's complete visual language: color palette, typography, components, layout principles, depth, do/don't, responsive behavior, and an agent prompt guide.

### How to use

When the user says **"make it look like [Brand]"**, **"[Brand]-style"**, **"like [Brand]'s site"**, or names an aesthetic direction (`minimal`, `editorial`, `brutalism`, `warm-editorial`, `trading-terminal`, `premium`), load the corresponding `<system>.md` file and treat it as the project's token source of truth. Combine with `taste-skill.md` for execution discipline.

---

### AI & LLM Platforms (15)

| File | Aesthetic |
|---|---|
| `claude.md` | Anthropic's AI assistant. Warm terracotta accent, parchment canvas, literary salon mood, clean editorial layout. |
| `cohere.md` | Enterprise AI platform. Vibrant gradients, data-rich dashboard aesthetic. |
| `elevenlabs.md` | AI voice platform. Dark cinematic UI, audio-waveform aesthetics. |
| `huggingface.md` | ML community hub. Sunny yellow accent, monospace identity, approachable open-source catalog feel. |
| `minimax.md` | AI model provider. Bold dark interface with neon accents. |
| `mistral.ai.md` | Open-weight LLM provider. French-engineered minimalism, purple-toned. |
| `ollama.md` | Run LLMs locally. Terminal-first, monochrome simplicity. |
| `openai.md` | Calm near-monochrome AI system anchored in deep teal-black with generous white space. |
| `opencode.ai.md` | AI coding platform. Developer-centric dark theme. |
| `perplexity.md` | Conversational AI search engine. Deep-dark canvas, sharp typography, citation-forward clarity. |
| `replicate.md` | Run ML models via API. Clean white canvas, code-forward. |
| `runwayml.md` | AI video generation. Cinematic dark UI, media-rich layout. |
| `together.ai.md` | Open-source AI infrastructure. Technical, blueprint-style design. |
| `voltagent.md` | AI agent framework. Void-black canvas, emerald accent, terminal-native. |
| `x.ai.md` | Stark monochrome, futuristic minimalism. |

### Developer Tools & IDEs (11)

| File | Aesthetic |
|---|---|
| `aside.md` | AI browser agent (project-original). Bright product-app marketing, custom display type, soft squircle controls, browser-product framing. |
| `cloudflare-kumo.md` | Cloudflare Kumo UI. Compact, semantic component language for technical web applications. |
| `cursor.md` | AI-first code editor. Sleek dark interface, gradient accents. |
| `expo.md` | React Native platform. Dark theme, tight letter-spacing, code-centric. |
| `github.md` | Code-forward platform. Functional density, blue-on-white precision, Primer hierarchy. |
| `lovable.md` | AI full-stack builder. Playful gradients, friendly dev aesthetic. |
| `mission-control.md` | Aerospace telemetry console. Dark command center, amber telemetry accents, instrument density. |
| `raycast.md` | Productivity launcher. Sleek dark chrome, vibrant gradient accents. |
| `superhuman.md` | Fast email client. Premium dark UI, keyboard-first, purple glow. |
| `vercel.md` | Frontend deployment platform. Black and white precision, Geist font. |
| `warp.md` | Modern terminal. Dark IDE-like interface, block-based command UI. |

### Backend, Database & DevOps (9)

| File | Aesthetic |
|---|---|
| `cisco.md` | Enterprise infrastructure brand. Dark trust surfaces, Cisco Blue signal, structured technical grid. |
| `clickhouse.md` | Fast analytics database. Yellow-accented, technical documentation style. |
| `composio.md` | Tool integration platform. Modern dark with colorful integration icons. |
| `hashicorp.md` | Infrastructure automation. Enterprise-clean, black and white. |
| `mongodb.md` | Document database. Green leaf branding, developer documentation focus. |
| `posthog.md` | Product analytics. Playful branding, developer-friendly dark UI. |
| `sanity.md` | Headless CMS. Red accent, content-first editorial layout. |
| `sentry.md` | Error monitoring. Dark dashboard, data-dense, pink-purple accent. |
| `supabase.md` | Open-source Firebase alternative. Dark emerald theme, code-first. |

### Productivity, Collaboration & SaaS (13)

| File | Aesthetic |
|---|---|
| `arc.md` | Translucent browser surfaces, playful color washes, spatial sidebar chrome. |
| `cal.md` | Open-source scheduling. Clean neutral UI, developer-oriented simplicity. |
| `discord.md` | Voice/chat platform. Deep blurple, dark-first surfaces, energetic community UI. |
| `duolingo.md` | Gamified learning platform. Bright owl green, chunky tactile shadows, friendly rounded controls. |
| `intercom.md` | Customer messaging. Friendly blue palette, conversational UI patterns. |
| `linear.app.md` | Project management for engineers. Ultra-minimal, precise, purple accent. |
| `loom.md` | Async video communication. Purple primary, friendly surfaces, video-first layout. |
| `mintlify.md` | Documentation platform. Clean, green-accented, reading-optimized. |
| `notion.md` | All-in-one workspace. Warm minimalism, serif headings, soft surfaces. |
| `resend.md` | Email API for developers. Minimal dark theme, monospace accents. |
| `slack.md` | Workplace communication platform. Aubergine-primary, multi-accent structured workspace. |
| `webex.md` | Enterprise collaboration platform. Momentum typography, blue action system. |
| `zapier.md` | Automation platform. Warm orange, friendly illustration-driven. |

### Design & Creative Tools (7)

| File | Aesthetic |
|---|---|
| `airtable.md` | Spreadsheet-database hybrid. Colorful, friendly, structured data aesthetic. |
| `canva.md` | Visual creation platform. Vivid purple-blue gradient, generous spacing, approachable studio chrome. |
| `clay.md` | Creative agency. Organic shapes, soft gradients, art-directed layout. |
| `figma.md` | Collaborative design tool. Vibrant multi-color, playful yet professional. |
| `framer.md` | Website builder. Bold black and blue, motion-first, design-forward. |
| `miro.md` | Visual collaboration. Bright yellow accent, infinite canvas aesthetic. |
| `webflow.md` | Visual web builder. Blue-accented, polished marketing site aesthetic. |

### Fintech & Crypto (7)

| File | Aesthetic |
|---|---|
| `binance.md` | Crypto exchange. Bold Binance Yellow on monochrome, trading-floor urgency. |
| `coinbase.md` | Crypto exchange. Clean blue identity, trust-focused, institutional feel. |
| `kraken.md` | Crypto trading platform. Purple-accented dark UI, data-dense dashboards. |
| `mastercard.md` | Global payments network. Warm cream canvas, orbital pill shapes, editorial warmth. |
| `revolut.md` | Digital banking. Sleek dark interface, gradient cards, fintech precision. |
| `stripe.md` | Payment infrastructure. Signature purple gradients, weight-300 elegance. |
| `wise.md` | International money transfer. Bright green accent, friendly and clear. |

### E-commerce & Retail (5)

| File | Aesthetic |
|---|---|
| `airbnb.md` | Travel marketplace. Warm coral accent, photography-driven, rounded UI. |
| `meta.md` | Tech retail store. Photography-first, binary light/dark surfaces, Meta Blue CTAs. |
| `nike.md` | Athletic retail. Monochrome UI, massive uppercase Futura, full-bleed photography. |
| `shopify.md` | E-commerce platform. Dark-first cinematic, neon green accent, ultra-light display type. |
| `starbucks.md` | Coffee retail flagship. Four-tier earth-green system, warm cream canvas, SoDoSans typography. |

### Media, Social & Consumer Tech (13)

| File | Aesthetic |
|---|---|
| `apple.md` | Consumer electronics. Premium white space, SF Pro, cinematic imagery. |
| `ibm.md` | Enterprise technology. Carbon design system, structured blue palette. |
| `nvidia.md` | GPU computing. Green-black energy, technical power aesthetic. |
| `pinterest.md` | Visual discovery platform. Red accent, masonry grid, image-first. |
| `playstation.md` | Gaming console retail. Three-surface channel layout, cyan hover-scale interaction. |
| `spacex.md` | Space technology. Stark black and white, full-bleed imagery, futuristic. |
| `spotify.md` | Music streaming. Vibrant green on dark, bold type, album-art-driven. |
| `theverge.md` | Tech editorial media. Acid-mint and ultraviolet accents, Manuka display type. |
| `uber.md` | Mobility platform. Bold black and white, tight type, urban energy. |
| `vodafone.md` | Global telecom brand. Monumental uppercase display, Vodafone Red chapter bands. |
| `wechat.md` | WeChat Mini Programs & messaging ecosystem. Clean utilitarian clarity, signature green actions. |
| `wired.md` | Tech magazine. Paper-white broadsheet density, custom serif, ink-blue links. |
| `xiaohongshu.md` | Lifestyle UGC social platform. Singular brand red, generous radii, card-stream feed. |

### Automotive (7)

| File | Aesthetic |
|---|---|
| `bmw.md` | Luxury automotive. Dark premium surfaces, precise German engineering aesthetic. |
| `bmw-m.md` | Motorsport performance sub-brand. Near-black cockpit surfaces, BMW M tricolor accents. |
| `bugatti.md` | Luxury hypercar. Cinema-black canvas, monochrome austerity, monumental display type. |
| `ferrari.md` | Luxury automotive. Chiaroscuro black-white editorial, Ferrari Red with extreme sparseness. |
| `lamborghini.md` | Luxury automotive. True black cathedral, gold accent, LamboType custom Neo-Grotesk. |
| `renault.md` | French automotive. Vivid aurora gradients, NouvelR proprietary typeface, zero-radius buttons. |
| `tesla.md` | Electric vehicles. Radical subtraction, cinematic full-viewport photography, Universal Sans. |

### Starter, Modern & Minimal Archetypes (13)

| File | Aesthetic |
|---|---|
| `clean.md` | Simplicity-focused system with ample whitespace and crisp legibility. |
| `contemporary.md` | Current-era minimalist design with modular grids and light/dark parity. |
| `default.md` | Neutral modern product-oriented starter when the brief specifies no strong mood. |
| `flat.md` | Two-dimensional minimalist style with clean typography and crisp color blocks. |
| `minimal.md` | Stripped-back system emphasizing whitespace, quiet structure, and restrained contrast. |
| `modern.md` | Contemporary editorial-modern style with balanced serif/sans rhythm and calm neutrals. |
| `mono.md` | Monospace-driven technical system with crisp grid alignment and high contrast. |
| `refined.md` | Curated modern minimal style with editorial serif accents and generous breathing room. |
| `shadcn.md` | Shadcn/ui-inspired monochrome component precision with neutral borders and clean focus rings. |
| `simple.md` | Straightforward, no-frills utility design with clear typography and neutral surfaces. |
| `sleek.md` | Streamlined modern minimalist aesthetic with crisp lines and subtle tonal depth. |
| `tom-modern.md` | Editorial-technical starter: neutral canvas, single vermillion accent, sharp corners. |
| `warm-editorial.md` | Serif-led magazine starter with terracotta accent on warm off-white paper. |

### Professional, Corporate & Enterprise Archetypes (10)

| File | Aesthetic |
|---|---|
| `ant.md` | Structured enterprise-focused design language emphasizing clarity and dense workflows. |
| `application.md` | SaaS app dashboard with purple-accented top-bar navigation and structured workspace panels. |
| `corporate.md` | Brand-aligned professional system with disciplined grids and muted authority. |
| `dashboard.md` | Dark cloud-platform dashboard aesthetic with modular telemetry panels and clear hierarchy. |
| `elegant.md` | Graceful, refined aesthetic with delicate typography and minimal ornament. |
| `enterprise.md` | Clean, high-contrast enterprise system tuned for data-driven workflows. |
| `luxury.md` | High-end dark aesthetic with commanding display type and restrained monochrome elegance. |
| `material.md` | Layered tonal surfaces, clear elevation hierarchy, and structured dynamic color roles. |
| `premium.md` | Precision-spaced premium product aesthetic with refined typography and tactile depth. |
| `professional.md` | Polished, business-ready visual system with modern typography and clear status tokens. |

### Bold, Expressive & Editorial Archetypes (21)

| File | Aesthetic |
|---|---|
| `artistic.md` | High-contrast expressive style with bold art-directed typography and color. |
| `atelier-zero.md` | Magazine-grade collage-driven studio system on warm paper canvas. |
| `bold.md` | Heavyweight display typography and high-contrast color statements. |
| `brutalism.md` | Raw anti-design aesthetic inspired by concrete architecture and Swiss grids. |
| `cafe.md` | Cozy warm-toned editorial interface with soft typography and welcoming surfaces. |
| `colorful.md` | Vibrant high-contrast palettes for energetic, memorable consumer experiences. |
| `creative.md` | Character-driven expressive typography and playful visual rhythm. |
| `doodle.md` | Hand-drawn sketch aesthetic with organic strokes and friendly illustration energy. |
| `dramatic.md` | High-contrast theatrical layouts with immersive full-bleed visual pacing. |
| `editorial.md` | Magazine-inspired editorial grid with refined serif typography and generous measure. |
| `energetic.md` | Dynamic vibrant style with thick borders, geometric shapes, and kinetic energy. |
| `expressive.md` | Personality-driven color and strong typographic voice for brand storytelling. |
| `fantasy.md` | Game-inspired rich color and ornate visual framing for immersive worlds. |
| `friendly.md` | Approachable consumer style with rounded geometry and generous whitespace. |
| `kami.md` | Editorial paper system (`紙`): warm parchment canvas, ink-blue accent, literary poise. |
| `lingo.md` | Playful minimal system with bright accents, rounded shapes, and tactile feedback. |
| `neobrutalism.md` | Modern brutalism with bold hard borders, vivid fills, and sharp offset geometry. |
| `publication.md` | Print-inspired visual language for long-form books, magazines, and reports. |
| `storytelling.md` | Narrative-driven editorial pacing combining imagery, copy, and chapter rhythm. |
| `urdu.md` | Urdu-first editorial/publication system with native RTL rhythm and Indus script care. |
| `vibrant.md` | Lively, colorful system with bold typography and warm energetic accents. |

### Layout, Morphism, Retro & Themed Archetypes (22)

| File | Aesthetic |
|---|---|
| `agentic.md` | Conversational AI-first interface with minimal chrome and clear outcome framing. |
| `bento.md` | Modular bento-grid composition with clear card hierarchy and balanced spacing. |
| `claymorphism.md` | Soft rounded 3D-like clay surfaces with playful inner and outer lighting. |
| `cosmic.md` | Futuristic sci-fi aesthetic on deep dark canvases with luminous accents. |
| `dithered.md` | Retro dot-pattern dithering aesthetic with limited-palette print character. |
| `futuristic.md` | Forward-looking technical interface with crisp geometric typography. |
| `glassmorphism.md` | Frosted translucent glass layers with subtle blur and crisp specular edges. |
| `gradient.md` | Smooth multi-stop color transitions and luminous gradient surfaces. |
| `hud.md` | Head-up display cockpit UI: phosphor green on near-black, all-caps telemetry. |
| `levels.md` | Conversion-focused structured layout built to reduce friction along clear decision steps. |
| `neon.md` | Electric neon accents paired with high-contrast dark surfaces. |
| `neumorphism.md` | Soft extruded tactile UI with paired light/dark shadows on monochrome surfaces. |
| `pacman.md` | Retro arcade style with pixel typography, dotted borders, and playful primary accents. |
| `paper.md` | Tactile paper-textured print aesthetic with restrained inks and clean serifs. |
| `perspective.md` | Spatial depth system using isometric framing and layered vanishing points. |
| `retro.md` | Throwback nostalgic palette and vintage display typography. |
| `skeumorphism.md` | Real-world material mimicry with tactile textures and physical affordances. |
| `spacious.md` | Generous whitespace, unhurried vertical cadence, and airy grid layouts. |
| `tetris.md` | Classic block-game inspired modular geometry with bright primary accents. |
| `totality-festival.md` | Dark event/festival visual system anchored on `#121318` with high-energy editorial contrast. |
| `trading-terminal.md` | Bloomberg-style financial trading terminal: dark-only, data-dense, cyan/amber telemetry. |
| `vintage.md` | Mid-century 1950s-1990s nostalgia with grainy textures and warm muted palettes. |

---

### Mood-based shortcuts (when user describes feeling, not naming a brand)

- **"Neutral / operational / clean default"** → `default.md`, `shadcn.md`, `clean.md`, `minimal.md`
- **"Premium / luxurious / expensive"** → `apple.md`, `stripe.md`, `vercel.md`, `linear.app.md`, `premium.md`, `luxury.md`
- **"Editorial / paper-like / readable"** → `notion.md`, `wired.md`, `claude.md`, `editorial.md`, `warm-editorial.md`, `kami.md`, `publication.md`
- **"Brutal / Swiss / industrial"** → `brutalism.md`, `neobrutalism.md`, `nike.md`, `bugatti.md`, `vodafone.md`
- **"Dark cinematic / dramatic"** → `runwayml.md`, `elevenlabs.md`, `superhuman.md`, `shopify.md`, `dramatic.md`
- **"Terminal / developer-native / telemetry"** → `vercel.md`, `warp.md`, `voltagent.md`, `ollama.md`, `mono.md`, `mission-control.md`, `trading-terminal.md`, `hud.md`
- **"AI browser / agentic UI / product-app launch"** → `aside.md`, `agentic.md`, `openai.md`, `perplexity.md`, `raycast.md`
- **"Warm / approachable / soft"** → `airbnb.md`, `notion.md`, `intercom.md`, `mastercard.md`, `cafe.md`, `friendly.md`
- **"Data-dense / dashboard / enterprise"** → `sentry.md`, `kraken.md`, `posthog.md`, `clickhouse.md`, `dashboard.md`, `enterprise.md`, `ant.md`
- **"Bold / sporty / monochrome punch"** → `nike.md`, `uber.md`, `tesla.md`, `binance.md`, `bmw-m.md`, `bold.md`
- **"Playful / colorful / friendly"** → `figma.md`, `airtable.md`, `zapier.md`, `lovable.md`, `duolingo.md`, `canva.md`, `vibrant.md`
