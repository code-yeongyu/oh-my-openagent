# ATTRIBUTION / NOTICE

This skill (`ultimate-browsing`, part of `@oh-my-opencode/shared-skills`) ships
project-original content and one vendored-and-modified upstream engine, and it
references one external project without including any of it.
Each component's provenance, license, and required notices are reproduced below.

---

## 1. insane-search engine — vendored upstream snapshot, modified

`engine/**` originates from the **insane-search** project and is NOT
project-original code, despite being heavily modified since import.

- Upstream source: https://github.com/fivetaku/insane-search
- Vendored into this repository on 2026-06-21 by commit
  **`a4e4ed797`** (`feat(ultimate-browsing): vendor insane-search engine (junk-excluded)`),
  via an explicit file whitelist that excluded caches and smoke-test junk.
- Baseline: the upstream state as of that date, a **pre-0.7.0 snapshot**.
  Upstream's CHANGELOG dates 0.7.0 to 2026-06-22; imported files carry no
  version marker. We have never re-vendored since; the tree has diverged in
  both directions.
- Modifications by this project (non-exhaustive): de-personalization
  (`4743199a5`), the Phase 2.5 surrogate retrieval stage and surrogate registry,
  the provenance/trust result contract, the `bias_check.py` no-site-name CI gate,
  module split of the fetch chain, and the Python test suite under
  `engine/tests/`.
- Selective upstream cherry-picks from `fivetaku/insane-search` (`v0.16.1..v0.19.1`,
  ported site-agnostically without regressing any KEEP invariant):
  - `v0.16.1`: URL credential masking (`engine/url_masking.py`) at output boundaries
    (`content_origin`, `final_url`, `--trace`, `source_url` headers).
  - `v0.16.3` / `v0.19.0`: untrusted-content prompt-injection envelope
    (`engine/content_safety.py`, `untrusted_content: true`, masked `content_origin`,
    `--json-content`, and R8 prompt-injection defense rules in `SKILL.md` /
    `references/insane-search/README.md`).
  - `v0.17.0`: X long-form post / X Article `api.fxtwitter.com` conditional
    fallback guidance in `references/insane-search/twitter.md`.
  - `v0.18.1`: deterministic raw-HTML `--field NAME=SELECTOR` extraction
    (`engine/field_extract.py`: `og:*`, `meta:<name>`, `jsonld.<path>`).
- No upstream `LICENSE` file was included in the vendored snapshot, so this
  repository has no upstream license text to reproduce here. Do not infer
  project-original licensing from that absence; treat `engine/**` as
  upstream-derived when reasoning about provenance.

The binding version policy — which upstream baseline we sit on, why we stay
pinned, what a future re-vendor must preserve, and what it must not import — is
[`engine/AGENTS.md` §UPSTREAM BASELINE AND VERSION POLICY](engine/AGENTS.md).

---

## 2. Project-original content (no third-party source vendored)

The following are authored by the oh-my-openagent project and carry no third-party
license obligation:

- `references/insane-search/**` — the Tier-1 reference docs.
- `scripts/extract_cookies.py`, `scripts/cookie_paths.py`, `scripts/cookie_crypto.py`
  and their tests — the cross-platform cookie module.
- `SKILL.md`, `references/chrome-stealth.md`.

These reference platform-native CLIs and public APIs by name (e.g. `xhs`, `yt-dlp`,
Jina Reader, public platform APIs). Those are external tools the user installs
separately; this skill includes none of their source.

---

## 3. Agent-Reach — external project, referenced only

Tier 1.5 points to the external **Agent-Reach** project:
https://github.com/Panniantong/Agent-Reach (reference note aligned with `v1.6.2`:
shortlink SSRF/local-file fix, dedicated browser `playwright<1.65`, OpenCLI `2.0.3`).

No local copy of Agent-Reach is included in this skill: no code, no documentation,
and no per-platform command reference. `SKILL.md` only tells the agent to read and
follow the upstream README and docs at that URL when a task needs Tier 1.5. Agent-Reach
is licensed and maintained by its upstream authors; see the upstream repository
for its license and notices.
