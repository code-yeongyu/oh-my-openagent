// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Corpus DATA (no behavior): mechanically derived from the hermes-agent
// trees (skills/ = 43 SKILL.md, optional-skills/ = 142 SKILL.md) by a
// deterministic generator script run over those trees: per skill the
// frontmatter name/license/category (metadata.hermes.category before
// top-level category before the first directory segment), the
// metadata.hermes presence flag, and the nearest LICENSE* file walking
// up from the skill dir to the repo root classified as MIT /
// Apache-2.0 / other. The lead's script/build-assets.ts extension
// consumes STAGING_MANIFEST to stage each tree byte-exactly to
// assets/skills-hermes/<name> with the per-subtree license notice attached.
// W6 rows H343-H407 (S3-B01..B43, S3-O01..O22). No skill body text is
// reproduced here; this module is an inventory + staging manifest.

export interface HermesCorpusSkill {
  name: string
  category: string
  license: string
  licenseSource: "frontmatter" | "license-file-chain" | "NONE_FOUND"
  nearestLicenseFile: string | null
  hasMetadataHermes: boolean
  sourceRel: string
  destPath: string
  licenseFlag: string | null
}

export interface HermesStagingEntry {
  name: string
  category: string
  sourceRel: string
  destPath: string
  license: string
  licenseFlag: string | null
}

export interface HermesStagingManifest {
  bundled: { sourceRoot: string; destRoot: string; entries: HermesStagingEntry[] }
  optional: { sourceRoot: string; destRoot: string; entries: HermesStagingEntry[] }
  counts: { bundled: number; optional: number }
  licenseNoticeBySubtree: Record<string, string>
}

export const BUNDLED_SKILL_INVENTORY: readonly HermesCorpusSkill[] = [
  {"name": "apple-notes", "category": "apple", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/apple/apple-notes", "destPath": "assets/skills-hermes/apple-notes", "licenseFlag": null},
  {"name": "apple-reminders", "category": "apple", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/apple/apple-reminders", "destPath": "assets/skills-hermes/apple-reminders", "licenseFlag": null},
  {"name": "findmy", "category": "apple", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/apple/findmy", "destPath": "assets/skills-hermes/findmy", "licenseFlag": null},
  {"name": "imessage", "category": "apple", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/apple/imessage", "destPath": "assets/skills-hermes/imessage", "licenseFlag": null},
  {"name": "claude-code", "category": "autonomous-ai-agents", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/autonomous-ai-agents/claude-code", "destPath": "assets/skills-hermes/claude-code", "licenseFlag": null},
  {"name": "codex", "category": "autonomous-ai-agents", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/autonomous-ai-agents/codex", "destPath": "assets/skills-hermes/codex", "licenseFlag": null},
  {"name": "computer-use", "category": "desktop", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/autonomous-ai-agents/computer-use", "destPath": "assets/skills-hermes/computer-use", "licenseFlag": null},
  {"name": "hermes-agent", "category": "autonomous-ai-agents", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/autonomous-ai-agents/hermes-agent", "destPath": "assets/skills-hermes/hermes-agent", "licenseFlag": null},
  {"name": "architecture-diagram", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/creative/architecture-diagram", "destPath": "assets/skills-hermes/architecture-diagram", "licenseFlag": null},
  {"name": "ascii-video", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/creative/ascii-video", "destPath": "assets/skills-hermes/ascii-video", "licenseFlag": null},
  {"name": "baoyu-infographic", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/creative/baoyu-infographic", "destPath": "assets/skills-hermes/baoyu-infographic", "licenseFlag": null},
  {"name": "claude-design", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/creative/claude-design", "destPath": "assets/skills-hermes/claude-design", "licenseFlag": null},
  {"name": "humanizer", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "skills/creative/humanizer/LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/creative/humanizer", "destPath": "assets/skills-hermes/humanizer", "licenseFlag": null},
  {"name": "manim-video", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/creative/manim-video", "destPath": "assets/skills-hermes/manim-video", "licenseFlag": null},
  {"name": "p5js", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/creative/p5js", "destPath": "assets/skills-hermes/p5js", "licenseFlag": null},
  {"name": "popular-web-designs", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": false, "sourceRel": "skills/creative/popular-web-designs", "destPath": "assets/skills-hermes/popular-web-designs", "licenseFlag": null},
  {"name": "songwriting-and-ai-music", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": false, "sourceRel": "skills/creative/songwriting-and-ai-music", "destPath": "assets/skills-hermes/songwriting-and-ai-music", "licenseFlag": null},
  {"name": "sdlc-review", "category": "devops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/devops/sdlc-review", "destPath": "assets/skills-hermes/sdlc-review", "licenseFlag": null},
  {"name": "email-inbox-triage", "category": "email", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/email/email-inbox-triage", "destPath": "assets/skills-hermes/email-inbox-triage", "licenseFlag": null},
  {"name": "himalaya", "category": "email", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/email/himalaya", "destPath": "assets/skills-hermes/himalaya", "licenseFlag": null},
  {"name": "youtube-content", "category": "media", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/media/youtube-content", "destPath": "assets/skills-hermes/youtube-content", "licenseFlag": null},
  {"name": "obsidian", "category": "note-taking", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/note-taking/obsidian", "destPath": "assets/skills-hermes/obsidian", "licenseFlag": null},
  {"name": "document-to-action-items", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/productivity/document-to-action-items", "destPath": "assets/skills-hermes/document-to-action-items", "licenseFlag": null},
  {"name": "maps", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/productivity/maps", "destPath": "assets/skills-hermes/maps", "licenseFlag": null},
  {"name": "meeting-action-items", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/productivity/meeting-action-items", "destPath": "assets/skills-hermes/meeting-action-items", "licenseFlag": null},
  {"name": "microsoft-office", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "skills/productivity/microsoft-office/LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/productivity/microsoft-office", "destPath": "assets/skills-hermes/microsoft-office", "licenseFlag": null},
  {"name": "pdf", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "skills/productivity/pdf/LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/productivity/pdf", "destPath": "assets/skills-hermes/pdf", "licenseFlag": null},
  {"name": "product-price-monitor", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/productivity/product-price-monitor", "destPath": "assets/skills-hermes/product-price-monitor", "licenseFlag": null},
  {"name": "teams-meeting-pipeline", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/productivity/teams-meeting-pipeline", "destPath": "assets/skills-hermes/teams-meeting-pipeline", "licenseFlag": null},
  {"name": "weekly-review-planning", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/productivity/weekly-review-planning", "destPath": "assets/skills-hermes/weekly-review-planning", "licenseFlag": null},
  {"name": "arxiv", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/research/arxiv", "destPath": "assets/skills-hermes/arxiv", "licenseFlag": null},
  {"name": "competitor-news-monitor", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/research/competitor-news-monitor", "destPath": "assets/skills-hermes/competitor-news-monitor", "licenseFlag": null},
  {"name": "grounded-citations", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/research/grounded-citations", "destPath": "assets/skills-hermes/grounded-citations", "licenseFlag": null},
  {"name": "xurl", "category": "social-media", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/social-media/xurl", "destPath": "assets/skills-hermes/xurl", "licenseFlag": null},
  {"name": "codebase-inspection", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/software-development/codebase-inspection", "destPath": "assets/skills-hermes/codebase-inspection", "licenseFlag": null},
  {"name": "dogfood", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/software-development/dogfood", "destPath": "assets/skills-hermes/dogfood", "licenseFlag": null},
  {"name": "github", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/software-development/github", "destPath": "assets/skills-hermes/github", "licenseFlag": null},
  {"name": "requesting-code-review", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/software-development/requesting-code-review", "destPath": "assets/skills-hermes/requesting-code-review", "licenseFlag": null},
  {"name": "simplify-code", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/software-development/simplify-code", "destPath": "assets/skills-hermes/simplify-code", "licenseFlag": null},
  {"name": "spike", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/software-development/spike", "destPath": "assets/skills-hermes/spike", "licenseFlag": null},
  {"name": "systematic-debugging", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/software-development/systematic-debugging", "destPath": "assets/skills-hermes/systematic-debugging", "licenseFlag": null},
  {"name": "test-driven-development", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/software-development/test-driven-development", "destPath": "assets/skills-hermes/test-driven-development", "licenseFlag": null},
  {"name": "blocked-page-recovery", "category": "web", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "skills/web/blocked-page-recovery", "destPath": "assets/skills-hermes/blocked-page-recovery", "licenseFlag": null},
]

export const OPTIONAL_SKILL_INVENTORY: readonly HermesCorpusSkill[] = [
  {"name": "agent-merge-conflict-arbiter", "category": "autonomous-ai-agents", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/autonomous-ai-agents/agent-merge-conflict-arbiter", "destPath": "assets/skills-hermes/agent-merge-conflict-arbiter", "licenseFlag": null},
  {"name": "antigravity-cli", "category": "autonomous-ai-agents", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/autonomous-ai-agents/antigravity-cli", "destPath": "assets/skills-hermes/antigravity-cli", "licenseFlag": null},
  {"name": "blackbox", "category": "autonomous-ai-agents", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/autonomous-ai-agents/blackbox", "destPath": "assets/skills-hermes/blackbox", "licenseFlag": null},
  {"name": "dynamic-workflow", "category": "autonomous-ai-agents", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/autonomous-ai-agents/dynamic-workflow", "destPath": "assets/skills-hermes/dynamic-workflow", "licenseFlag": null},
  {"name": "grok", "category": "autonomous-ai-agents", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/autonomous-ai-agents/grok", "destPath": "assets/skills-hermes/grok", "licenseFlag": null},
  {"name": "opencode", "category": "autonomous-ai-agents", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/autonomous-ai-agents/opencode", "destPath": "assets/skills-hermes/opencode", "licenseFlag": null},
  {"name": "openhands", "category": "autonomous-ai-agents", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/autonomous-ai-agents/openhands", "destPath": "assets/skills-hermes/openhands", "licenseFlag": null},
  {"name": "evm", "category": "blockchain", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/blockchain/evm", "destPath": "assets/skills-hermes/evm", "licenseFlag": null},
  {"name": "hyperliquid", "category": "blockchain", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/blockchain/hyperliquid", "destPath": "assets/skills-hermes/hyperliquid", "licenseFlag": null},
  {"name": "solana", "category": "blockchain", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/blockchain/solana", "destPath": "assets/skills-hermes/solana", "licenseFlag": null},
  {"name": "one-three-one-rule", "category": "communication", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/communication/one-three-one-rule", "destPath": "assets/skills-hermes/one-three-one-rule", "licenseFlag": null},
  {"name": "ai-presenter-video", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "optional-skills/creative/ai-presenter-video/LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/ai-presenter-video", "destPath": "assets/skills-hermes/ai-presenter-video", "licenseFlag": null},
  {"name": "anatomy", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "optional-skills/creative/anatomy/LICENSE.txt", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/anatomy", "destPath": "assets/skills-hermes/anatomy", "licenseFlag": null},
  {"name": "archify", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/archify", "destPath": "assets/skills-hermes/archify", "licenseFlag": null},
  {"name": "ascii-art", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/ascii-art", "destPath": "assets/skills-hermes/ascii-art", "licenseFlag": null},
  {"name": "auteur", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "optional-skills/creative/auteur/LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/auteur", "destPath": "assets/skills-hermes/auteur", "licenseFlag": null},
  {"name": "baoyu-article-illustrator", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/baoyu-article-illustrator", "destPath": "assets/skills-hermes/baoyu-article-illustrator", "licenseFlag": null},
  {"name": "baoyu-comic", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/baoyu-comic", "destPath": "assets/skills-hermes/baoyu-comic", "licenseFlag": null},
  {"name": "brag", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/brag", "destPath": "assets/skills-hermes/brag", "licenseFlag": null},
  {"name": "brag-slim", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/brag-slim", "destPath": "assets/skills-hermes/brag-slim", "licenseFlag": null},
  {"name": "comfyui", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/comfyui", "destPath": "assets/skills-hermes/comfyui", "licenseFlag": null},
  {"name": "concept-diagrams", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/concept-diagrams", "destPath": "assets/skills-hermes/concept-diagrams", "licenseFlag": null},
  {"name": "creative-ideation", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/creative-ideation", "destPath": "assets/skills-hermes/creative-ideation", "licenseFlag": null},
  {"name": "design-md", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/design-md", "destPath": "assets/skills-hermes/design-md", "licenseFlag": null},
  {"name": "draw-your-font", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/draw-your-font", "destPath": "assets/skills-hermes/draw-your-font", "licenseFlag": null},
  {"name": "dream-loop", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "optional-skills/creative/dream-loop/LICENSE.txt", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/dream-loop", "destPath": "assets/skills-hermes/dream-loop", "licenseFlag": null},
  {"name": "excalidraw", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/excalidraw", "destPath": "assets/skills-hermes/excalidraw", "licenseFlag": null},
  {"name": "heartmula", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/heartmula", "destPath": "assets/skills-hermes/heartmula", "licenseFlag": null},
  {"name": "hyperframes", "category": "creative", "license": "Apache-2.0", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/hyperframes", "destPath": "assets/skills-hermes/hyperframes", "licenseFlag": null},
  {"name": "impeccable", "category": "creative", "license": "Apache-2.0", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/impeccable", "destPath": "assets/skills-hermes/impeccable", "licenseFlag": null},
  {"name": "ip-as-logo", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "optional-skills/creative/ip-as-logo/LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/ip-as-logo", "destPath": "assets/skills-hermes/ip-as-logo", "licenseFlag": null},
  {"name": "kanban-video-orchestrator", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/kanban-video-orchestrator", "destPath": "assets/skills-hermes/kanban-video-orchestrator", "licenseFlag": null},
  {"name": "meme-generation", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/meme-generation", "destPath": "assets/skills-hermes/meme-generation", "licenseFlag": null},
  {"name": "mono-color", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "optional-skills/creative/mono-color/LICENSE.txt", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/mono-color", "destPath": "assets/skills-hermes/mono-color", "licenseFlag": null},
  {"name": "pixel-art", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/pixel-art", "destPath": "assets/skills-hermes/pixel-art", "licenseFlag": null},
  {"name": "pretext", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/pretext", "destPath": "assets/skills-hermes/pretext", "licenseFlag": null},
  {"name": "simple-english", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/simple-english", "destPath": "assets/skills-hermes/simple-english", "licenseFlag": null},
  {"name": "sketch", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/sketch", "destPath": "assets/skills-hermes/sketch", "licenseFlag": null},
  {"name": "social-media-content-calendar", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/social-media-content-calendar", "destPath": "assets/skills-hermes/social-media-content-calendar", "licenseFlag": null},
  {"name": "system-atlas", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "optional-skills/creative/system-atlas/LICENSE.txt", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/system-atlas", "destPath": "assets/skills-hermes/system-atlas", "licenseFlag": null},
  {"name": "tldraw-offline", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/tldraw-offline", "destPath": "assets/skills-hermes/tldraw-offline", "licenseFlag": null},
  {"name": "unreal-mcp", "category": "creative", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/creative/unreal-mcp", "destPath": "assets/skills-hermes/unreal-mcp", "licenseFlag": null},
  {"name": "jupyter-notebook", "category": "data-science", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/data-science/jupyter-notebook", "destPath": "assets/skills-hermes/jupyter-notebook", "licenseFlag": null},
  {"name": "actual-setup", "category": "devops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/devops/actual-setup", "destPath": "assets/skills-hermes/actual-setup", "licenseFlag": null},
  {"name": "docker-management", "category": "devops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/devops/docker-management", "destPath": "assets/skills-hermes/docker-management", "licenseFlag": null},
  {"name": "hermes-s6-container-supervision", "category": "devops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/devops/hermes-s6-container-supervision", "destPath": "assets/skills-hermes/hermes-s6-container-supervision", "licenseFlag": null},
  {"name": "inference-sh-cli", "category": "devops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/devops/inference-sh-cli", "destPath": "assets/skills-hermes/inference-sh-cli", "licenseFlag": null},
  {"name": "pinggy-tunnel", "category": "devops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/devops/pinggy-tunnel", "destPath": "assets/skills-hermes/pinggy-tunnel", "licenseFlag": null},
  {"name": "setup-wizard-generator", "category": "devops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/devops/setup-wizard-generator", "destPath": "assets/skills-hermes/setup-wizard-generator", "licenseFlag": null},
  {"name": "watchers", "category": "devops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/devops/watchers", "destPath": "assets/skills-hermes/watchers", "licenseFlag": null},
  {"name": "adversarial-ux-test", "category": "dogfood", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/dogfood/adversarial-ux-test", "destPath": "assets/skills-hermes/adversarial-ux-test", "licenseFlag": null},
  {"name": "agentmail", "category": "email", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/email/agentmail", "destPath": "assets/skills-hermes/agentmail", "licenseFlag": null},
  {"name": "3-statement-model", "category": "finance", "license": "Apache-2.0", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/finance/3-statement-model", "destPath": "assets/skills-hermes/3-statement-model", "licenseFlag": null},
  {"name": "comps-analysis", "category": "finance", "license": "Apache-2.0", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/finance/comps-analysis", "destPath": "assets/skills-hermes/comps-analysis", "licenseFlag": null},
  {"name": "dcf-model", "category": "finance", "license": "Apache-2.0", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/finance/dcf-model", "destPath": "assets/skills-hermes/dcf-model", "licenseFlag": null},
  {"name": "excel-author", "category": "finance", "license": "Apache-2.0", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/finance/excel-author", "destPath": "assets/skills-hermes/excel-author", "licenseFlag": null},
  {"name": "lbo-model", "category": "finance", "license": "Apache-2.0", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/finance/lbo-model", "destPath": "assets/skills-hermes/lbo-model", "licenseFlag": null},
  {"name": "merger-model", "category": "finance", "license": "Apache-2.0", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/finance/merger-model", "destPath": "assets/skills-hermes/merger-model", "licenseFlag": null},
  {"name": "polymarket", "category": "finance", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": false, "sourceRel": "optional-skills/finance/polymarket", "destPath": "assets/skills-hermes/polymarket", "licenseFlag": null},
  {"name": "pptx-author", "category": "finance", "license": "Apache-2.0", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/finance/pptx-author", "destPath": "assets/skills-hermes/pptx-author", "licenseFlag": null},
  {"name": "stocks", "category": "finance", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/finance/stocks", "destPath": "assets/skills-hermes/stocks", "licenseFlag": null},
  {"name": "minecraft-modpack-server", "category": "gaming", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": false, "sourceRel": "optional-skills/gaming/minecraft-modpack-server", "destPath": "assets/skills-hermes/minecraft-modpack-server", "licenseFlag": null},
  {"name": "pokemon-player", "category": "gaming", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": false, "sourceRel": "optional-skills/gaming/pokemon-player", "destPath": "assets/skills-hermes/pokemon-player", "licenseFlag": null},
  {"name": "fitness-nutrition", "category": "health", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/health/fitness-nutrition", "destPath": "assets/skills-hermes/fitness-nutrition", "licenseFlag": null},
  {"name": "neuroskill-bci", "category": "health", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/health/neuroskill-bci", "destPath": "assets/skills-hermes/neuroskill-bci", "licenseFlag": null},
  {"name": "fastmcp", "category": "mcp", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mcp/fastmcp", "destPath": "assets/skills-hermes/fastmcp", "licenseFlag": null},
  {"name": "mcp-oauth-remote-gateway", "category": "mcp", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mcp/mcp-oauth-remote-gateway", "destPath": "assets/skills-hermes/mcp-oauth-remote-gateway", "licenseFlag": null},
  {"name": "mcporter", "category": "mcp", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mcp/mcporter", "destPath": "assets/skills-hermes/mcporter", "licenseFlag": null},
  {"name": "gif-search", "category": "media", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/media/gif-search", "destPath": "assets/skills-hermes/gif-search", "licenseFlag": null},
  {"name": "songsee", "category": "media", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/media/songsee", "destPath": "assets/skills-hermes/songsee", "licenseFlag": null},
  {"name": "accelerate", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/accelerate", "destPath": "assets/skills-hermes/accelerate", "licenseFlag": null},
  {"name": "chroma", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/chroma", "destPath": "assets/skills-hermes/chroma", "licenseFlag": null},
  {"name": "evaluating-llms-harness", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/evaluation/evaluating-llms-harness", "destPath": "assets/skills-hermes/evaluating-llms-harness", "licenseFlag": null},
  {"name": "faiss", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/faiss", "destPath": "assets/skills-hermes/faiss", "licenseFlag": null},
  {"name": "flash-attention", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/flash-attention", "destPath": "assets/skills-hermes/flash-attention", "licenseFlag": null},
  {"name": "llama-cpp", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/inference/llama-cpp", "destPath": "assets/skills-hermes/llama-cpp", "licenseFlag": null},
  {"name": "serving-llms-vllm", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/inference/serving-llms-vllm", "destPath": "assets/skills-hermes/serving-llms-vllm", "licenseFlag": null},
  {"name": "lambda-labs", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/lambda-labs", "destPath": "assets/skills-hermes/lambda-labs", "licenseFlag": null},
  {"name": "modal", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/modal", "destPath": "assets/skills-hermes/modal", "licenseFlag": null},
  {"name": "segment-anything-model", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/models/segment-anything-model", "destPath": "assets/skills-hermes/segment-anything-model", "licenseFlag": null},
  {"name": "nemo-curator", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/nemo-curator", "destPath": "assets/skills-hermes/nemo-curator", "licenseFlag": null},
  {"name": "obliteratus", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/obliteratus", "destPath": "assets/skills-hermes/obliteratus", "licenseFlag": null},
  {"name": "peft", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/peft", "destPath": "assets/skills-hermes/peft", "licenseFlag": null},
  {"name": "pytorch-fsdp", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/pytorch-fsdp", "destPath": "assets/skills-hermes/pytorch-fsdp", "licenseFlag": null},
  {"name": "pytorch-lightning", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/pytorch-lightning", "destPath": "assets/skills-hermes/pytorch-lightning", "licenseFlag": null},
  {"name": "dspy", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/research/dspy", "destPath": "assets/skills-hermes/dspy", "licenseFlag": null},
  {"name": "saelens", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/saelens", "destPath": "assets/skills-hermes/saelens", "licenseFlag": null},
  {"name": "simpo", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/simpo", "destPath": "assets/skills-hermes/simpo", "licenseFlag": null},
  {"name": "slime", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/slime", "destPath": "assets/skills-hermes/slime", "licenseFlag": null},
  {"name": "tensorrt-llm", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/tensorrt-llm", "destPath": "assets/skills-hermes/tensorrt-llm", "licenseFlag": null},
  {"name": "torchtitan", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/torchtitan", "destPath": "assets/skills-hermes/torchtitan", "licenseFlag": null},
  {"name": "axolotl", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/training/axolotl", "destPath": "assets/skills-hermes/axolotl", "licenseFlag": null},
  {"name": "unsloth", "category": "mlops", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/mlops/training/unsloth", "destPath": "assets/skills-hermes/unsloth", "licenseFlag": null},
  {"name": "stripe-link-cli", "category": "payments", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/payments/stripe-link-cli", "destPath": "assets/skills-hermes/stripe-link-cli", "licenseFlag": null},
  {"name": "stripe-projects", "category": "payments", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/payments/stripe-projects", "destPath": "assets/skills-hermes/stripe-projects", "licenseFlag": null},
  {"name": "box", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/productivity/box", "destPath": "assets/skills-hermes/box", "licenseFlag": null},
  {"name": "canvas", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/productivity/canvas", "destPath": "assets/skills-hermes/canvas", "licenseFlag": null},
  {"name": "decision-questionnaire", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/productivity/decision-questionnaire", "destPath": "assets/skills-hermes/decision-questionnaire", "licenseFlag": null},
  {"name": "google-workspace", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/productivity/google-workspace", "destPath": "assets/skills-hermes/google-workspace", "licenseFlag": null},
  {"name": "here-now", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/productivity/here-now", "destPath": "assets/skills-hermes/here-now", "licenseFlag": null},
  {"name": "live-dashboard", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/productivity/live-dashboard", "destPath": "assets/skills-hermes/live-dashboard", "licenseFlag": null},
  {"name": "memento-flashcards", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/productivity/memento-flashcards", "destPath": "assets/skills-hermes/memento-flashcards", "licenseFlag": null},
  {"name": "property-listings", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/productivity/property-listings", "destPath": "assets/skills-hermes/property-listings", "licenseFlag": null},
  {"name": "shop", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/productivity/shop", "destPath": "assets/skills-hermes/shop", "licenseFlag": null},
  {"name": "siyuan", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/productivity/siyuan", "destPath": "assets/skills-hermes/siyuan", "licenseFlag": null},
  {"name": "telephony", "category": "productivity", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/productivity/telephony", "destPath": "assets/skills-hermes/telephony", "licenseFlag": null},
  {"name": "bioinformatics", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/bioinformatics", "destPath": "assets/skills-hermes/bioinformatics", "licenseFlag": null},
  {"name": "blogwatcher", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/blogwatcher", "destPath": "assets/skills-hermes/blogwatcher", "licenseFlag": null},
  {"name": "darwinian-evolver", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/darwinian-evolver", "destPath": "assets/skills-hermes/darwinian-evolver", "licenseFlag": null},
  {"name": "domain-intel", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/domain-intel", "destPath": "assets/skills-hermes/domain-intel", "licenseFlag": null},
  {"name": "drug-discovery", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/drug-discovery", "destPath": "assets/skills-hermes/drug-discovery", "licenseFlag": null},
  {"name": "gitnexus-explorer", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/gitnexus-explorer", "destPath": "assets/skills-hermes/gitnexus-explorer", "licenseFlag": null},
  {"name": "llm-wiki", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/llm-wiki", "destPath": "assets/skills-hermes/llm-wiki", "licenseFlag": null},
  {"name": "osint-investigation", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/osint-investigation", "destPath": "assets/skills-hermes/osint-investigation", "licenseFlag": null},
  {"name": "parallel-cli", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/parallel-cli", "destPath": "assets/skills-hermes/parallel-cli", "licenseFlag": null},
  {"name": "qmd", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/qmd", "destPath": "assets/skills-hermes/qmd", "licenseFlag": null},
  {"name": "research-paper-writing", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/research-paper-writing", "destPath": "assets/skills-hermes/research-paper-writing", "licenseFlag": null},
  {"name": "rss-feeds", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/rss-feeds", "destPath": "assets/skills-hermes/rss-feeds", "licenseFlag": null},
  {"name": "scrapling", "category": "research", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/research/scrapling", "destPath": "assets/skills-hermes/scrapling", "licenseFlag": null},
  {"name": "1password", "category": "security", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/security/1password", "destPath": "assets/skills-hermes/1password", "licenseFlag": null},
  {"name": "godmode", "category": "security", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/security/godmode", "destPath": "assets/skills-hermes/godmode", "licenseFlag": null},
  {"name": "oss-forensics", "category": "security", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/security/oss-forensics", "destPath": "assets/skills-hermes/oss-forensics", "licenseFlag": null},
  {"name": "sherlock", "category": "security", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/security/sherlock", "destPath": "assets/skills-hermes/sherlock", "licenseFlag": null},
  {"name": "unbroker", "category": "security", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/security/unbroker", "destPath": "assets/skills-hermes/unbroker", "licenseFlag": null},
  {"name": "web-pentest", "category": "security", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/security/web-pentest", "destPath": "assets/skills-hermes/web-pentest", "licenseFlag": null},
  {"name": "openhue", "category": "smart-home", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/smart-home/openhue", "destPath": "assets/skills-hermes/openhue", "licenseFlag": null},
  {"name": "reddit-reading", "category": "social-media", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/social-media/reddit-reading", "destPath": "assets/skills-hermes/reddit-reading", "licenseFlag": null},
  {"name": "ast-grep", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "optional-skills/software-development/ast-grep/LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/software-development/ast-grep", "destPath": "assets/skills-hermes/ast-grep", "licenseFlag": null},
  {"name": "code-wiki", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/software-development/code-wiki", "destPath": "assets/skills-hermes/code-wiki", "licenseFlag": null},
  {"name": "grill-me", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/software-development/grill-me", "destPath": "assets/skills-hermes/grill-me", "licenseFlag": null},
  {"name": "hermes-agent-skill-authoring", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/software-development/hermes-agent-skill-authoring", "destPath": "assets/skills-hermes/hermes-agent-skill-authoring", "licenseFlag": null},
  {"name": "inspecting-hermes-desktop-dom", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/software-development/inspecting-hermes-desktop-dom", "destPath": "assets/skills-hermes/inspecting-hermes-desktop-dom", "licenseFlag": null},
  {"name": "node-inspect-debugger", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/software-development/node-inspect-debugger", "destPath": "assets/skills-hermes/node-inspect-debugger", "licenseFlag": null},
  {"name": "pr-lens", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "optional-skills/software-development/pr-lens/LICENSE.txt", "hasMetadataHermes": true, "sourceRel": "optional-skills/software-development/pr-lens", "destPath": "assets/skills-hermes/pr-lens", "licenseFlag": null},
  {"name": "python-debugpy", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/software-development/python-debugpy", "destPath": "assets/skills-hermes/python-debugpy", "licenseFlag": null},
  {"name": "rest-graphql-debug", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/software-development/rest-graphql-debug", "destPath": "assets/skills-hermes/rest-graphql-debug", "licenseFlag": null},
  {"name": "subagent-driven-development", "category": "software-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/software-development/subagent-driven-development", "destPath": "assets/skills-hermes/subagent-driven-development", "licenseFlag": null},
  {"name": "cloudflare-temporary-deploy", "category": "web-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/web-development/cloudflare-temporary-deploy", "destPath": "assets/skills-hermes/cloudflare-temporary-deploy", "licenseFlag": null},
  {"name": "har-derived-api-client", "category": "web-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/web-development/har-derived-api-client", "destPath": "assets/skills-hermes/har-derived-api-client", "licenseFlag": null},
  {"name": "page-agent", "category": "web-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/web-development/page-agent", "destPath": "assets/skills-hermes/page-agent", "licenseFlag": null},
  {"name": "publish-site", "category": "web-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "LICENSE", "hasMetadataHermes": true, "sourceRel": "optional-skills/web-development/publish-site", "destPath": "assets/skills-hermes/publish-site", "licenseFlag": null},
  {"name": "scrollcraft", "category": "web-development", "license": "MIT", "licenseSource": "frontmatter", "nearestLicenseFile": "optional-skills/web-development/scrollcraft/LICENSE.txt", "hasMetadataHermes": true, "sourceRel": "optional-skills/web-development/scrollcraft", "destPath": "assets/skills-hermes/scrollcraft", "licenseFlag": null},
]

export const STAGING_MANIFEST: HermesStagingManifest = {
  "bundled": {
    "sourceRoot": "skills",
    "destRoot": "assets/skills",
    "entries": [
      {
        "name": "apple-notes",
        "category": "apple",
        "sourceRel": "skills/apple/apple-notes",
        "destPath": "assets/skills-hermes/apple-notes",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "apple-reminders",
        "category": "apple",
        "sourceRel": "skills/apple/apple-reminders",
        "destPath": "assets/skills-hermes/apple-reminders",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "findmy",
        "category": "apple",
        "sourceRel": "skills/apple/findmy",
        "destPath": "assets/skills-hermes/findmy",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "imessage",
        "category": "apple",
        "sourceRel": "skills/apple/imessage",
        "destPath": "assets/skills-hermes/imessage",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "claude-code",
        "category": "autonomous-ai-agents",
        "sourceRel": "skills/autonomous-ai-agents/claude-code",
        "destPath": "assets/skills-hermes/claude-code",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "codex",
        "category": "autonomous-ai-agents",
        "sourceRel": "skills/autonomous-ai-agents/codex",
        "destPath": "assets/skills-hermes/codex",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "computer-use",
        "category": "desktop",
        "sourceRel": "skills/autonomous-ai-agents/computer-use",
        "destPath": "assets/skills-hermes/computer-use",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "hermes-agent",
        "category": "autonomous-ai-agents",
        "sourceRel": "skills/autonomous-ai-agents/hermes-agent",
        "destPath": "assets/skills-hermes/hermes-agent",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "architecture-diagram",
        "category": "creative",
        "sourceRel": "skills/creative/architecture-diagram",
        "destPath": "assets/skills-hermes/architecture-diagram",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "ascii-video",
        "category": "creative",
        "sourceRel": "skills/creative/ascii-video",
        "destPath": "assets/skills-hermes/ascii-video",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "baoyu-infographic",
        "category": "creative",
        "sourceRel": "skills/creative/baoyu-infographic",
        "destPath": "assets/skills-hermes/baoyu-infographic",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "claude-design",
        "category": "creative",
        "sourceRel": "skills/creative/claude-design",
        "destPath": "assets/skills-hermes/claude-design",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "humanizer",
        "category": "creative",
        "sourceRel": "skills/creative/humanizer",
        "destPath": "assets/skills-hermes/humanizer",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "manim-video",
        "category": "creative",
        "sourceRel": "skills/creative/manim-video",
        "destPath": "assets/skills-hermes/manim-video",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "p5js",
        "category": "creative",
        "sourceRel": "skills/creative/p5js",
        "destPath": "assets/skills-hermes/p5js",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "popular-web-designs",
        "category": "creative",
        "sourceRel": "skills/creative/popular-web-designs",
        "destPath": "assets/skills-hermes/popular-web-designs",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "songwriting-and-ai-music",
        "category": "creative",
        "sourceRel": "skills/creative/songwriting-and-ai-music",
        "destPath": "assets/skills-hermes/songwriting-and-ai-music",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "sdlc-review",
        "category": "devops",
        "sourceRel": "skills/devops/sdlc-review",
        "destPath": "assets/skills-hermes/sdlc-review",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "email-inbox-triage",
        "category": "email",
        "sourceRel": "skills/email/email-inbox-triage",
        "destPath": "assets/skills-hermes/email-inbox-triage",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "himalaya",
        "category": "email",
        "sourceRel": "skills/email/himalaya",
        "destPath": "assets/skills-hermes/himalaya",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "youtube-content",
        "category": "media",
        "sourceRel": "skills/media/youtube-content",
        "destPath": "assets/skills-hermes/youtube-content",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "obsidian",
        "category": "note-taking",
        "sourceRel": "skills/note-taking/obsidian",
        "destPath": "assets/skills-hermes/obsidian",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "document-to-action-items",
        "category": "productivity",
        "sourceRel": "skills/productivity/document-to-action-items",
        "destPath": "assets/skills-hermes/document-to-action-items",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "maps",
        "category": "productivity",
        "sourceRel": "skills/productivity/maps",
        "destPath": "assets/skills-hermes/maps",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "meeting-action-items",
        "category": "productivity",
        "sourceRel": "skills/productivity/meeting-action-items",
        "destPath": "assets/skills-hermes/meeting-action-items",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "microsoft-office",
        "category": "productivity",
        "sourceRel": "skills/productivity/microsoft-office",
        "destPath": "assets/skills-hermes/microsoft-office",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "pdf",
        "category": "productivity",
        "sourceRel": "skills/productivity/pdf",
        "destPath": "assets/skills-hermes/pdf",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "product-price-monitor",
        "category": "productivity",
        "sourceRel": "skills/productivity/product-price-monitor",
        "destPath": "assets/skills-hermes/product-price-monitor",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "teams-meeting-pipeline",
        "category": "productivity",
        "sourceRel": "skills/productivity/teams-meeting-pipeline",
        "destPath": "assets/skills-hermes/teams-meeting-pipeline",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "weekly-review-planning",
        "category": "productivity",
        "sourceRel": "skills/productivity/weekly-review-planning",
        "destPath": "assets/skills-hermes/weekly-review-planning",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "arxiv",
        "category": "research",
        "sourceRel": "skills/research/arxiv",
        "destPath": "assets/skills-hermes/arxiv",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "competitor-news-monitor",
        "category": "research",
        "sourceRel": "skills/research/competitor-news-monitor",
        "destPath": "assets/skills-hermes/competitor-news-monitor",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "grounded-citations",
        "category": "research",
        "sourceRel": "skills/research/grounded-citations",
        "destPath": "assets/skills-hermes/grounded-citations",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "xurl",
        "category": "social-media",
        "sourceRel": "skills/social-media/xurl",
        "destPath": "assets/skills-hermes/xurl",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "codebase-inspection",
        "category": "software-development",
        "sourceRel": "skills/software-development/codebase-inspection",
        "destPath": "assets/skills-hermes/codebase-inspection",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "dogfood",
        "category": "software-development",
        "sourceRel": "skills/software-development/dogfood",
        "destPath": "assets/skills-hermes/dogfood",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "github",
        "category": "software-development",
        "sourceRel": "skills/software-development/github",
        "destPath": "assets/skills-hermes/github",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "requesting-code-review",
        "category": "software-development",
        "sourceRel": "skills/software-development/requesting-code-review",
        "destPath": "assets/skills-hermes/requesting-code-review",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "simplify-code",
        "category": "software-development",
        "sourceRel": "skills/software-development/simplify-code",
        "destPath": "assets/skills-hermes/simplify-code",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "spike",
        "category": "software-development",
        "sourceRel": "skills/software-development/spike",
        "destPath": "assets/skills-hermes/spike",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "systematic-debugging",
        "category": "software-development",
        "sourceRel": "skills/software-development/systematic-debugging",
        "destPath": "assets/skills-hermes/systematic-debugging",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "test-driven-development",
        "category": "software-development",
        "sourceRel": "skills/software-development/test-driven-development",
        "destPath": "assets/skills-hermes/test-driven-development",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "blocked-page-recovery",
        "category": "web",
        "sourceRel": "skills/web/blocked-page-recovery",
        "destPath": "assets/skills-hermes/blocked-page-recovery",
        "license": "MIT",
        "licenseFlag": null
      }
    ]
  },
  "optional": {
    "sourceRoot": "optional-skills",
    "destRoot": "assets/skills",
    "entries": [
      {
        "name": "agent-merge-conflict-arbiter",
        "category": "autonomous-ai-agents",
        "sourceRel": "optional-skills/autonomous-ai-agents/agent-merge-conflict-arbiter",
        "destPath": "assets/skills-hermes/agent-merge-conflict-arbiter",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "antigravity-cli",
        "category": "autonomous-ai-agents",
        "sourceRel": "optional-skills/autonomous-ai-agents/antigravity-cli",
        "destPath": "assets/skills-hermes/antigravity-cli",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "blackbox",
        "category": "autonomous-ai-agents",
        "sourceRel": "optional-skills/autonomous-ai-agents/blackbox",
        "destPath": "assets/skills-hermes/blackbox",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "dynamic-workflow",
        "category": "autonomous-ai-agents",
        "sourceRel": "optional-skills/autonomous-ai-agents/dynamic-workflow",
        "destPath": "assets/skills-hermes/dynamic-workflow",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "grok",
        "category": "autonomous-ai-agents",
        "sourceRel": "optional-skills/autonomous-ai-agents/grok",
        "destPath": "assets/skills-hermes/grok",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "opencode",
        "category": "autonomous-ai-agents",
        "sourceRel": "optional-skills/autonomous-ai-agents/opencode",
        "destPath": "assets/skills-hermes/opencode",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "openhands",
        "category": "autonomous-ai-agents",
        "sourceRel": "optional-skills/autonomous-ai-agents/openhands",
        "destPath": "assets/skills-hermes/openhands",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "evm",
        "category": "blockchain",
        "sourceRel": "optional-skills/blockchain/evm",
        "destPath": "assets/skills-hermes/evm",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "hyperliquid",
        "category": "blockchain",
        "sourceRel": "optional-skills/blockchain/hyperliquid",
        "destPath": "assets/skills-hermes/hyperliquid",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "solana",
        "category": "blockchain",
        "sourceRel": "optional-skills/blockchain/solana",
        "destPath": "assets/skills-hermes/solana",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "one-three-one-rule",
        "category": "communication",
        "sourceRel": "optional-skills/communication/one-three-one-rule",
        "destPath": "assets/skills-hermes/one-three-one-rule",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "ai-presenter-video",
        "category": "creative",
        "sourceRel": "optional-skills/creative/ai-presenter-video",
        "destPath": "assets/skills-hermes/ai-presenter-video",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "anatomy",
        "category": "creative",
        "sourceRel": "optional-skills/creative/anatomy",
        "destPath": "assets/skills-hermes/anatomy",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "archify",
        "category": "creative",
        "sourceRel": "optional-skills/creative/archify",
        "destPath": "assets/skills-hermes/archify",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "ascii-art",
        "category": "creative",
        "sourceRel": "optional-skills/creative/ascii-art",
        "destPath": "assets/skills-hermes/ascii-art",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "auteur",
        "category": "creative",
        "sourceRel": "optional-skills/creative/auteur",
        "destPath": "assets/skills-hermes/auteur",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "baoyu-article-illustrator",
        "category": "creative",
        "sourceRel": "optional-skills/creative/baoyu-article-illustrator",
        "destPath": "assets/skills-hermes/baoyu-article-illustrator",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "baoyu-comic",
        "category": "creative",
        "sourceRel": "optional-skills/creative/baoyu-comic",
        "destPath": "assets/skills-hermes/baoyu-comic",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "brag",
        "category": "creative",
        "sourceRel": "optional-skills/creative/brag",
        "destPath": "assets/skills-hermes/brag",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "brag-slim",
        "category": "creative",
        "sourceRel": "optional-skills/creative/brag-slim",
        "destPath": "assets/skills-hermes/brag-slim",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "comfyui",
        "category": "creative",
        "sourceRel": "optional-skills/creative/comfyui",
        "destPath": "assets/skills-hermes/comfyui",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "concept-diagrams",
        "category": "creative",
        "sourceRel": "optional-skills/creative/concept-diagrams",
        "destPath": "assets/skills-hermes/concept-diagrams",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "creative-ideation",
        "category": "creative",
        "sourceRel": "optional-skills/creative/creative-ideation",
        "destPath": "assets/skills-hermes/creative-ideation",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "design-md",
        "category": "creative",
        "sourceRel": "optional-skills/creative/design-md",
        "destPath": "assets/skills-hermes/design-md",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "draw-your-font",
        "category": "creative",
        "sourceRel": "optional-skills/creative/draw-your-font",
        "destPath": "assets/skills-hermes/draw-your-font",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "dream-loop",
        "category": "creative",
        "sourceRel": "optional-skills/creative/dream-loop",
        "destPath": "assets/skills-hermes/dream-loop",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "excalidraw",
        "category": "creative",
        "sourceRel": "optional-skills/creative/excalidraw",
        "destPath": "assets/skills-hermes/excalidraw",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "heartmula",
        "category": "creative",
        "sourceRel": "optional-skills/creative/heartmula",
        "destPath": "assets/skills-hermes/heartmula",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "hyperframes",
        "category": "creative",
        "sourceRel": "optional-skills/creative/hyperframes",
        "destPath": "assets/skills-hermes/hyperframes",
        "license": "Apache-2.0",
        "licenseFlag": null
      },
      {
        "name": "impeccable",
        "category": "creative",
        "sourceRel": "optional-skills/creative/impeccable",
        "destPath": "assets/skills-hermes/impeccable",
        "license": "Apache-2.0",
        "licenseFlag": null
      },
      {
        "name": "ip-as-logo",
        "category": "creative",
        "sourceRel": "optional-skills/creative/ip-as-logo",
        "destPath": "assets/skills-hermes/ip-as-logo",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "kanban-video-orchestrator",
        "category": "creative",
        "sourceRel": "optional-skills/creative/kanban-video-orchestrator",
        "destPath": "assets/skills-hermes/kanban-video-orchestrator",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "meme-generation",
        "category": "creative",
        "sourceRel": "optional-skills/creative/meme-generation",
        "destPath": "assets/skills-hermes/meme-generation",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "mono-color",
        "category": "creative",
        "sourceRel": "optional-skills/creative/mono-color",
        "destPath": "assets/skills-hermes/mono-color",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "pixel-art",
        "category": "creative",
        "sourceRel": "optional-skills/creative/pixel-art",
        "destPath": "assets/skills-hermes/pixel-art",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "pretext",
        "category": "creative",
        "sourceRel": "optional-skills/creative/pretext",
        "destPath": "assets/skills-hermes/pretext",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "simple-english",
        "category": "creative",
        "sourceRel": "optional-skills/creative/simple-english",
        "destPath": "assets/skills-hermes/simple-english",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "sketch",
        "category": "creative",
        "sourceRel": "optional-skills/creative/sketch",
        "destPath": "assets/skills-hermes/sketch",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "social-media-content-calendar",
        "category": "creative",
        "sourceRel": "optional-skills/creative/social-media-content-calendar",
        "destPath": "assets/skills-hermes/social-media-content-calendar",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "system-atlas",
        "category": "creative",
        "sourceRel": "optional-skills/creative/system-atlas",
        "destPath": "assets/skills-hermes/system-atlas",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "tldraw-offline",
        "category": "creative",
        "sourceRel": "optional-skills/creative/tldraw-offline",
        "destPath": "assets/skills-hermes/tldraw-offline",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "unreal-mcp",
        "category": "creative",
        "sourceRel": "optional-skills/creative/unreal-mcp",
        "destPath": "assets/skills-hermes/unreal-mcp",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "jupyter-notebook",
        "category": "data-science",
        "sourceRel": "optional-skills/data-science/jupyter-notebook",
        "destPath": "assets/skills-hermes/jupyter-notebook",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "actual-setup",
        "category": "devops",
        "sourceRel": "optional-skills/devops/actual-setup",
        "destPath": "assets/skills-hermes/actual-setup",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "docker-management",
        "category": "devops",
        "sourceRel": "optional-skills/devops/docker-management",
        "destPath": "assets/skills-hermes/docker-management",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "hermes-s6-container-supervision",
        "category": "devops",
        "sourceRel": "optional-skills/devops/hermes-s6-container-supervision",
        "destPath": "assets/skills-hermes/hermes-s6-container-supervision",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "inference-sh-cli",
        "category": "devops",
        "sourceRel": "optional-skills/devops/inference-sh-cli",
        "destPath": "assets/skills-hermes/inference-sh-cli",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "pinggy-tunnel",
        "category": "devops",
        "sourceRel": "optional-skills/devops/pinggy-tunnel",
        "destPath": "assets/skills-hermes/pinggy-tunnel",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "setup-wizard-generator",
        "category": "devops",
        "sourceRel": "optional-skills/devops/setup-wizard-generator",
        "destPath": "assets/skills-hermes/setup-wizard-generator",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "watchers",
        "category": "devops",
        "sourceRel": "optional-skills/devops/watchers",
        "destPath": "assets/skills-hermes/watchers",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "adversarial-ux-test",
        "category": "dogfood",
        "sourceRel": "optional-skills/dogfood/adversarial-ux-test",
        "destPath": "assets/skills-hermes/adversarial-ux-test",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "agentmail",
        "category": "email",
        "sourceRel": "optional-skills/email/agentmail",
        "destPath": "assets/skills-hermes/agentmail",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "3-statement-model",
        "category": "finance",
        "sourceRel": "optional-skills/finance/3-statement-model",
        "destPath": "assets/skills-hermes/3-statement-model",
        "license": "Apache-2.0",
        "licenseFlag": null
      },
      {
        "name": "comps-analysis",
        "category": "finance",
        "sourceRel": "optional-skills/finance/comps-analysis",
        "destPath": "assets/skills-hermes/comps-analysis",
        "license": "Apache-2.0",
        "licenseFlag": null
      },
      {
        "name": "dcf-model",
        "category": "finance",
        "sourceRel": "optional-skills/finance/dcf-model",
        "destPath": "assets/skills-hermes/dcf-model",
        "license": "Apache-2.0",
        "licenseFlag": null
      },
      {
        "name": "excel-author",
        "category": "finance",
        "sourceRel": "optional-skills/finance/excel-author",
        "destPath": "assets/skills-hermes/excel-author",
        "license": "Apache-2.0",
        "licenseFlag": null
      },
      {
        "name": "lbo-model",
        "category": "finance",
        "sourceRel": "optional-skills/finance/lbo-model",
        "destPath": "assets/skills-hermes/lbo-model",
        "license": "Apache-2.0",
        "licenseFlag": null
      },
      {
        "name": "merger-model",
        "category": "finance",
        "sourceRel": "optional-skills/finance/merger-model",
        "destPath": "assets/skills-hermes/merger-model",
        "license": "Apache-2.0",
        "licenseFlag": null
      },
      {
        "name": "polymarket",
        "category": "finance",
        "sourceRel": "optional-skills/finance/polymarket",
        "destPath": "assets/skills-hermes/polymarket",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "pptx-author",
        "category": "finance",
        "sourceRel": "optional-skills/finance/pptx-author",
        "destPath": "assets/skills-hermes/pptx-author",
        "license": "Apache-2.0",
        "licenseFlag": null
      },
      {
        "name": "stocks",
        "category": "finance",
        "sourceRel": "optional-skills/finance/stocks",
        "destPath": "assets/skills-hermes/stocks",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "minecraft-modpack-server",
        "category": "gaming",
        "sourceRel": "optional-skills/gaming/minecraft-modpack-server",
        "destPath": "assets/skills-hermes/minecraft-modpack-server",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "pokemon-player",
        "category": "gaming",
        "sourceRel": "optional-skills/gaming/pokemon-player",
        "destPath": "assets/skills-hermes/pokemon-player",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "fitness-nutrition",
        "category": "health",
        "sourceRel": "optional-skills/health/fitness-nutrition",
        "destPath": "assets/skills-hermes/fitness-nutrition",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "neuroskill-bci",
        "category": "health",
        "sourceRel": "optional-skills/health/neuroskill-bci",
        "destPath": "assets/skills-hermes/neuroskill-bci",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "fastmcp",
        "category": "mcp",
        "sourceRel": "optional-skills/mcp/fastmcp",
        "destPath": "assets/skills-hermes/fastmcp",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "mcp-oauth-remote-gateway",
        "category": "mcp",
        "sourceRel": "optional-skills/mcp/mcp-oauth-remote-gateway",
        "destPath": "assets/skills-hermes/mcp-oauth-remote-gateway",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "mcporter",
        "category": "mcp",
        "sourceRel": "optional-skills/mcp/mcporter",
        "destPath": "assets/skills-hermes/mcporter",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "gif-search",
        "category": "media",
        "sourceRel": "optional-skills/media/gif-search",
        "destPath": "assets/skills-hermes/gif-search",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "songsee",
        "category": "media",
        "sourceRel": "optional-skills/media/songsee",
        "destPath": "assets/skills-hermes/songsee",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "accelerate",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/accelerate",
        "destPath": "assets/skills-hermes/accelerate",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "chroma",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/chroma",
        "destPath": "assets/skills-hermes/chroma",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "evaluating-llms-harness",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/evaluation/evaluating-llms-harness",
        "destPath": "assets/skills-hermes/evaluating-llms-harness",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "faiss",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/faiss",
        "destPath": "assets/skills-hermes/faiss",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "flash-attention",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/flash-attention",
        "destPath": "assets/skills-hermes/flash-attention",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "llama-cpp",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/inference/llama-cpp",
        "destPath": "assets/skills-hermes/llama-cpp",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "serving-llms-vllm",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/inference/serving-llms-vllm",
        "destPath": "assets/skills-hermes/serving-llms-vllm",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "lambda-labs",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/lambda-labs",
        "destPath": "assets/skills-hermes/lambda-labs",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "modal",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/modal",
        "destPath": "assets/skills-hermes/modal",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "segment-anything-model",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/models/segment-anything-model",
        "destPath": "assets/skills-hermes/segment-anything-model",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "nemo-curator",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/nemo-curator",
        "destPath": "assets/skills-hermes/nemo-curator",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "obliteratus",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/obliteratus",
        "destPath": "assets/skills-hermes/obliteratus",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "peft",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/peft",
        "destPath": "assets/skills-hermes/peft",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "pytorch-fsdp",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/pytorch-fsdp",
        "destPath": "assets/skills-hermes/pytorch-fsdp",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "pytorch-lightning",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/pytorch-lightning",
        "destPath": "assets/skills-hermes/pytorch-lightning",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "dspy",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/research/dspy",
        "destPath": "assets/skills-hermes/dspy",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "saelens",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/saelens",
        "destPath": "assets/skills-hermes/saelens",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "simpo",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/simpo",
        "destPath": "assets/skills-hermes/simpo",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "slime",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/slime",
        "destPath": "assets/skills-hermes/slime",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "tensorrt-llm",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/tensorrt-llm",
        "destPath": "assets/skills-hermes/tensorrt-llm",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "torchtitan",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/torchtitan",
        "destPath": "assets/skills-hermes/torchtitan",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "axolotl",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/training/axolotl",
        "destPath": "assets/skills-hermes/axolotl",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "unsloth",
        "category": "mlops",
        "sourceRel": "optional-skills/mlops/training/unsloth",
        "destPath": "assets/skills-hermes/unsloth",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "stripe-link-cli",
        "category": "payments",
        "sourceRel": "optional-skills/payments/stripe-link-cli",
        "destPath": "assets/skills-hermes/stripe-link-cli",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "stripe-projects",
        "category": "payments",
        "sourceRel": "optional-skills/payments/stripe-projects",
        "destPath": "assets/skills-hermes/stripe-projects",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "box",
        "category": "productivity",
        "sourceRel": "optional-skills/productivity/box",
        "destPath": "assets/skills-hermes/box",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "canvas",
        "category": "productivity",
        "sourceRel": "optional-skills/productivity/canvas",
        "destPath": "assets/skills-hermes/canvas",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "decision-questionnaire",
        "category": "productivity",
        "sourceRel": "optional-skills/productivity/decision-questionnaire",
        "destPath": "assets/skills-hermes/decision-questionnaire",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "google-workspace",
        "category": "productivity",
        "sourceRel": "optional-skills/productivity/google-workspace",
        "destPath": "assets/skills-hermes/google-workspace",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "here-now",
        "category": "productivity",
        "sourceRel": "optional-skills/productivity/here-now",
        "destPath": "assets/skills-hermes/here-now",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "live-dashboard",
        "category": "productivity",
        "sourceRel": "optional-skills/productivity/live-dashboard",
        "destPath": "assets/skills-hermes/live-dashboard",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "memento-flashcards",
        "category": "productivity",
        "sourceRel": "optional-skills/productivity/memento-flashcards",
        "destPath": "assets/skills-hermes/memento-flashcards",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "property-listings",
        "category": "productivity",
        "sourceRel": "optional-skills/productivity/property-listings",
        "destPath": "assets/skills-hermes/property-listings",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "shop",
        "category": "productivity",
        "sourceRel": "optional-skills/productivity/shop",
        "destPath": "assets/skills-hermes/shop",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "siyuan",
        "category": "productivity",
        "sourceRel": "optional-skills/productivity/siyuan",
        "destPath": "assets/skills-hermes/siyuan",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "telephony",
        "category": "productivity",
        "sourceRel": "optional-skills/productivity/telephony",
        "destPath": "assets/skills-hermes/telephony",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "bioinformatics",
        "category": "research",
        "sourceRel": "optional-skills/research/bioinformatics",
        "destPath": "assets/skills-hermes/bioinformatics",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "blogwatcher",
        "category": "research",
        "sourceRel": "optional-skills/research/blogwatcher",
        "destPath": "assets/skills-hermes/blogwatcher",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "darwinian-evolver",
        "category": "research",
        "sourceRel": "optional-skills/research/darwinian-evolver",
        "destPath": "assets/skills-hermes/darwinian-evolver",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "domain-intel",
        "category": "research",
        "sourceRel": "optional-skills/research/domain-intel",
        "destPath": "assets/skills-hermes/domain-intel",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "drug-discovery",
        "category": "research",
        "sourceRel": "optional-skills/research/drug-discovery",
        "destPath": "assets/skills-hermes/drug-discovery",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "gitnexus-explorer",
        "category": "research",
        "sourceRel": "optional-skills/research/gitnexus-explorer",
        "destPath": "assets/skills-hermes/gitnexus-explorer",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "llm-wiki",
        "category": "research",
        "sourceRel": "optional-skills/research/llm-wiki",
        "destPath": "assets/skills-hermes/llm-wiki",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "osint-investigation",
        "category": "research",
        "sourceRel": "optional-skills/research/osint-investigation",
        "destPath": "assets/skills-hermes/osint-investigation",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "parallel-cli",
        "category": "research",
        "sourceRel": "optional-skills/research/parallel-cli",
        "destPath": "assets/skills-hermes/parallel-cli",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "qmd",
        "category": "research",
        "sourceRel": "optional-skills/research/qmd",
        "destPath": "assets/skills-hermes/qmd",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "research-paper-writing",
        "category": "research",
        "sourceRel": "optional-skills/research/research-paper-writing",
        "destPath": "assets/skills-hermes/research-paper-writing",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "rss-feeds",
        "category": "research",
        "sourceRel": "optional-skills/research/rss-feeds",
        "destPath": "assets/skills-hermes/rss-feeds",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "scrapling",
        "category": "research",
        "sourceRel": "optional-skills/research/scrapling",
        "destPath": "assets/skills-hermes/scrapling",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "1password",
        "category": "security",
        "sourceRel": "optional-skills/security/1password",
        "destPath": "assets/skills-hermes/1password",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "godmode",
        "category": "security",
        "sourceRel": "optional-skills/security/godmode",
        "destPath": "assets/skills-hermes/godmode",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "oss-forensics",
        "category": "security",
        "sourceRel": "optional-skills/security/oss-forensics",
        "destPath": "assets/skills-hermes/oss-forensics",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "sherlock",
        "category": "security",
        "sourceRel": "optional-skills/security/sherlock",
        "destPath": "assets/skills-hermes/sherlock",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "unbroker",
        "category": "security",
        "sourceRel": "optional-skills/security/unbroker",
        "destPath": "assets/skills-hermes/unbroker",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "web-pentest",
        "category": "security",
        "sourceRel": "optional-skills/security/web-pentest",
        "destPath": "assets/skills-hermes/web-pentest",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "openhue",
        "category": "smart-home",
        "sourceRel": "optional-skills/smart-home/openhue",
        "destPath": "assets/skills-hermes/openhue",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "reddit-reading",
        "category": "social-media",
        "sourceRel": "optional-skills/social-media/reddit-reading",
        "destPath": "assets/skills-hermes/reddit-reading",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "ast-grep",
        "category": "software-development",
        "sourceRel": "optional-skills/software-development/ast-grep",
        "destPath": "assets/skills-hermes/ast-grep",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "code-wiki",
        "category": "software-development",
        "sourceRel": "optional-skills/software-development/code-wiki",
        "destPath": "assets/skills-hermes/code-wiki",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "grill-me",
        "category": "software-development",
        "sourceRel": "optional-skills/software-development/grill-me",
        "destPath": "assets/skills-hermes/grill-me",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "hermes-agent-skill-authoring",
        "category": "software-development",
        "sourceRel": "optional-skills/software-development/hermes-agent-skill-authoring",
        "destPath": "assets/skills-hermes/hermes-agent-skill-authoring",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "inspecting-hermes-desktop-dom",
        "category": "software-development",
        "sourceRel": "optional-skills/software-development/inspecting-hermes-desktop-dom",
        "destPath": "assets/skills-hermes/inspecting-hermes-desktop-dom",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "node-inspect-debugger",
        "category": "software-development",
        "sourceRel": "optional-skills/software-development/node-inspect-debugger",
        "destPath": "assets/skills-hermes/node-inspect-debugger",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "pr-lens",
        "category": "software-development",
        "sourceRel": "optional-skills/software-development/pr-lens",
        "destPath": "assets/skills-hermes/pr-lens",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "python-debugpy",
        "category": "software-development",
        "sourceRel": "optional-skills/software-development/python-debugpy",
        "destPath": "assets/skills-hermes/python-debugpy",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "rest-graphql-debug",
        "category": "software-development",
        "sourceRel": "optional-skills/software-development/rest-graphql-debug",
        "destPath": "assets/skills-hermes/rest-graphql-debug",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "subagent-driven-development",
        "category": "software-development",
        "sourceRel": "optional-skills/software-development/subagent-driven-development",
        "destPath": "assets/skills-hermes/subagent-driven-development",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "cloudflare-temporary-deploy",
        "category": "web-development",
        "sourceRel": "optional-skills/web-development/cloudflare-temporary-deploy",
        "destPath": "assets/skills-hermes/cloudflare-temporary-deploy",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "har-derived-api-client",
        "category": "web-development",
        "sourceRel": "optional-skills/web-development/har-derived-api-client",
        "destPath": "assets/skills-hermes/har-derived-api-client",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "page-agent",
        "category": "web-development",
        "sourceRel": "optional-skills/web-development/page-agent",
        "destPath": "assets/skills-hermes/page-agent",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "publish-site",
        "category": "web-development",
        "sourceRel": "optional-skills/web-development/publish-site",
        "destPath": "assets/skills-hermes/publish-site",
        "license": "MIT",
        "licenseFlag": null
      },
      {
        "name": "scrollcraft",
        "category": "web-development",
        "sourceRel": "optional-skills/web-development/scrollcraft",
        "destPath": "assets/skills-hermes/scrollcraft",
        "license": "MIT",
        "licenseFlag": null
      }
    ]
  },
  "counts": {
    "bundled": 43,
    "optional": 142
  },
  "licenseNoticeBySubtree": {
    "skills/apple/apple-notes": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/apple/apple-reminders": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/apple/findmy": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/apple/imessage": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/autonomous-ai-agents/claude-code": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/autonomous-ai-agents/codex": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/autonomous-ai-agents/computer-use": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/autonomous-ai-agents/hermes-agent": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/creative/architecture-diagram": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/creative/ascii-video": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/creative/baoyu-infographic": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/creative/claude-design": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/creative/humanizer": "MIT (source: frontmatter; nearest LICENSE file: skills/creative/humanizer/LICENSE)",
    "skills/creative/manim-video": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/creative/p5js": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/creative/popular-web-designs": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/creative/songwriting-and-ai-music": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/devops/sdlc-review": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/email/email-inbox-triage": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/email/himalaya": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/media/youtube-content": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/note-taking/obsidian": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/productivity/document-to-action-items": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/productivity/maps": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/productivity/meeting-action-items": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/productivity/microsoft-office": "MIT (source: frontmatter; nearest LICENSE file: skills/productivity/microsoft-office/LICENSE)",
    "skills/productivity/pdf": "MIT (source: frontmatter; nearest LICENSE file: skills/productivity/pdf/LICENSE)",
    "skills/productivity/product-price-monitor": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/productivity/teams-meeting-pipeline": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/productivity/weekly-review-planning": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/research/arxiv": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/research/competitor-news-monitor": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/research/grounded-citations": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/social-media/xurl": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/software-development/codebase-inspection": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/software-development/dogfood": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/software-development/github": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/software-development/requesting-code-review": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/software-development/simplify-code": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/software-development/spike": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/software-development/systematic-debugging": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/software-development/test-driven-development": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "skills/web/blocked-page-recovery": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/autonomous-ai-agents/agent-merge-conflict-arbiter": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/autonomous-ai-agents/antigravity-cli": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/autonomous-ai-agents/blackbox": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/autonomous-ai-agents/dynamic-workflow": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/autonomous-ai-agents/grok": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/autonomous-ai-agents/opencode": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/autonomous-ai-agents/openhands": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/blockchain/evm": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/blockchain/hyperliquid": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/blockchain/solana": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/communication/one-three-one-rule": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/ai-presenter-video": "MIT (source: frontmatter; nearest LICENSE file: optional-skills/creative/ai-presenter-video/LICENSE)",
    "optional-skills/creative/anatomy": "MIT (source: frontmatter; nearest LICENSE file: optional-skills/creative/anatomy/LICENSE.txt)",
    "optional-skills/creative/archify": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/ascii-art": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/auteur": "MIT (source: frontmatter; nearest LICENSE file: optional-skills/creative/auteur/LICENSE)",
    "optional-skills/creative/baoyu-article-illustrator": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/baoyu-comic": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/brag": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/brag-slim": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/comfyui": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/concept-diagrams": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/creative-ideation": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/design-md": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/draw-your-font": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/dream-loop": "MIT (source: frontmatter; nearest LICENSE file: optional-skills/creative/dream-loop/LICENSE.txt)",
    "optional-skills/creative/excalidraw": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/heartmula": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/hyperframes": "Apache-2.0 (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/impeccable": "Apache-2.0 (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/ip-as-logo": "MIT (source: frontmatter; nearest LICENSE file: optional-skills/creative/ip-as-logo/LICENSE)",
    "optional-skills/creative/kanban-video-orchestrator": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/meme-generation": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/mono-color": "MIT (source: frontmatter; nearest LICENSE file: optional-skills/creative/mono-color/LICENSE.txt)",
    "optional-skills/creative/pixel-art": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/pretext": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/simple-english": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/sketch": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/social-media-content-calendar": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/system-atlas": "MIT (source: frontmatter; nearest LICENSE file: optional-skills/creative/system-atlas/LICENSE.txt)",
    "optional-skills/creative/tldraw-offline": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/creative/unreal-mcp": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/data-science/jupyter-notebook": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/devops/actual-setup": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/devops/docker-management": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/devops/hermes-s6-container-supervision": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/devops/inference-sh-cli": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/devops/pinggy-tunnel": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/devops/setup-wizard-generator": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/devops/watchers": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/dogfood/adversarial-ux-test": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/email/agentmail": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/finance/3-statement-model": "Apache-2.0 (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/finance/comps-analysis": "Apache-2.0 (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/finance/dcf-model": "Apache-2.0 (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/finance/excel-author": "Apache-2.0 (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/finance/lbo-model": "Apache-2.0 (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/finance/merger-model": "Apache-2.0 (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/finance/polymarket": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/finance/pptx-author": "Apache-2.0 (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/finance/stocks": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/gaming/minecraft-modpack-server": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/gaming/pokemon-player": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/health/fitness-nutrition": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/health/neuroskill-bci": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mcp/fastmcp": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mcp/mcp-oauth-remote-gateway": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mcp/mcporter": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/media/gif-search": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/media/songsee": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/accelerate": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/chroma": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/evaluation/evaluating-llms-harness": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/faiss": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/flash-attention": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/inference/llama-cpp": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/inference/serving-llms-vllm": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/lambda-labs": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/modal": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/models/segment-anything-model": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/nemo-curator": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/obliteratus": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/peft": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/pytorch-fsdp": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/pytorch-lightning": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/research/dspy": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/saelens": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/simpo": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/slime": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/tensorrt-llm": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/torchtitan": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/training/axolotl": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/mlops/training/unsloth": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/payments/stripe-link-cli": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/payments/stripe-projects": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/productivity/box": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/productivity/canvas": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/productivity/decision-questionnaire": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/productivity/google-workspace": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/productivity/here-now": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/productivity/live-dashboard": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/productivity/memento-flashcards": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/productivity/property-listings": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/productivity/shop": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/productivity/siyuan": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/productivity/telephony": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/bioinformatics": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/blogwatcher": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/darwinian-evolver": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/domain-intel": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/drug-discovery": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/gitnexus-explorer": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/llm-wiki": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/osint-investigation": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/parallel-cli": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/qmd": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/research-paper-writing": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/rss-feeds": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/research/scrapling": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/security/1password": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/security/godmode": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/security/oss-forensics": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/security/sherlock": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/security/unbroker": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/security/web-pentest": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/smart-home/openhue": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/social-media/reddit-reading": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/software-development/ast-grep": "MIT (source: frontmatter; nearest LICENSE file: optional-skills/software-development/ast-grep/LICENSE)",
    "optional-skills/software-development/code-wiki": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/software-development/grill-me": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/software-development/hermes-agent-skill-authoring": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/software-development/inspecting-hermes-desktop-dom": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/software-development/node-inspect-debugger": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/software-development/pr-lens": "MIT (source: frontmatter; nearest LICENSE file: optional-skills/software-development/pr-lens/LICENSE.txt)",
    "optional-skills/software-development/python-debugpy": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/software-development/rest-graphql-debug": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/software-development/subagent-driven-development": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/web-development/cloudflare-temporary-deploy": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/web-development/har-derived-api-client": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/web-development/page-agent": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/web-development/publish-site": "MIT (source: frontmatter; nearest LICENSE file: LICENSE)",
    "optional-skills/web-development/scrollcraft": "MIT (source: frontmatter; nearest LICENSE file: optional-skills/web-development/scrollcraft/LICENSE.txt)"
  }
}

export const ALL_CORPUS_SKILLS: readonly HermesCorpusSkill[] = [...BUNDLED_SKILL_INVENTORY, ...OPTIONAL_SKILL_INVENTORY]

export function corpusSkillsWithLicenseFlags(): HermesCorpusSkill[] {
  return ALL_CORPUS_SKILLS.filter((s) => s.licenseFlag !== null)
}
