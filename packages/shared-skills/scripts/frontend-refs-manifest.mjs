import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { designpowersMaterializeMap, designpowersRelativePaths } from "./designpowers-refs-manifest.mjs"

const here = dirname(fileURLToPath(import.meta.url))
export const sharedSkillsRoot = join(here, "..")
export const frontendSkillRoot = join(sharedSkillsRoot, "skills", "frontend")
export const upstreamsRoot = join(sharedSkillsRoot, "upstreams")

export const designOriginals = [
  "README.md",
  "_INDEX.md",
  "ambience-skill.md",
  "aside.md",
  "clone-from-url.md",
  "component-catalogs.md",
  "design-system-architecture.md",
  "dribbble.md",
  "grounding.md",
  "interaction-skill.md",
  "layout-skill.md",
  "lazyweb.md",
  "print-paged-media.md",
  "react-dev-tooling-skill.md",
  "stylegallery.md",
]

export const brandStems = [
  "agentic",
  "airbnb",
  "airtable",
  "ant",
  "apple",
  "application",
  "arc",
  "artistic",
  "atelier-zero",
  "bento",
  "binance",
  "bmw",
  "bmw-m",
  "bold",
  "brutalism",
  "bugatti",
  "cafe",
  "cal",
  "canva",
  "cisco",
  "claude",
  "clay",
  "claymorphism",
  "clean",
  "clickhouse",
  "cloudflare-kumo",
  "cohere",
  "coinbase",
  "colorful",
  "composio",
  "contemporary",
  "corporate",
  "cosmic",
  "creative",
  "cursor",
  "dashboard",
  "default",
  "discord",
  "dithered",
  "doodle",
  "dramatic",
  "duolingo",
  "editorial",
  "elegant",
  "elevenlabs",
  "energetic",
  "enterprise",
  "expo",
  "expressive",
  "fantasy",
  "ferrari",
  "figma",
  "flat",
  "framer",
  "friendly",
  "futuristic",
  "github",
  "glassmorphism",
  "gradient",
  "hashicorp",
  "hud",
  "huggingface",
  "ibm",
  "intercom",
  "kami",
  "kraken",
  "lamborghini",
  "levels",
  "linear.app",
  "lingo",
  "loom",
  "lovable",
  "luxury",
  "mastercard",
  "material",
  "meta",
  "minimal",
  "minimax",
  "mintlify",
  "miro",
  "mission-control",
  "mistral.ai",
  "modern",
  "mongodb",
  "mono",
  "neobrutalism",
  "neon",
  "neumorphism",
  "nike",
  "notion",
  "nvidia",
  "ollama",
  "openai",
  "opencode.ai",
  "pacman",
  "paper",
  "perplexity",
  "perspective",
  "pinterest",
  "playstation",
  "posthog",
  "premium",
  "professional",
  "publication",
  "raycast",
  "refined",
  "renault",
  "replicate",
  "resend",
  "retro",
  "revolut",
  "runwayml",
  "sanity",
  "sentry",
  "shadcn",
  "shopify",
  "simple",
  "skeumorphism",
  "slack",
  "sleek",
  "spacex",
  "spacious",
  "spotify",
  "starbucks",
  "storytelling",
  "stripe",
  "supabase",
  "superhuman",
  "tesla",
  "tetris",
  "theverge",
  "together.ai",
  "tom-modern",
  "totality-festival",
  "trading-terminal",
  "uber",
  "urdu",
  "vercel",
  "vibrant",
  "vintage",
  "vodafone",
  "voltagent",
  "warm-editorial",
  "warp",
  "webex",
  "webflow",
  "wechat",
  "wired",
  "wise",
  "x.ai",
  "xiaohongshu",
  "zapier",
]

export const tasteSkillFiles = {
  "taste-skill.md": "skills/taste-skill/SKILL.md",
  "taste-copywriting.md": "skills/taste-copywriting/SKILL.md",
}

function upstreamBrandDir(brand) {
  return brand.replace(/\./g, "-")
}

function designMaterializeMap() {
  const map = {}
  for (const brand of brandStems) {
    map[`references/design/${brand}.md`] = {
      upstream: "open-design",
      source: `design-systems/${upstreamBrandDir(brand)}/DESIGN.md`,
    }
  }
  for (const [fileName, source] of Object.entries(tasteSkillFiles)) {
    map[`references/design/${fileName}`] = { upstream: "taste-skill", source }
  }
  return map
}

export function thirdPartyMaterializeMap() {
  return { ...designMaterializeMap(), ...designpowersMaterializeMap() }
}

export function thirdPartyRelativePaths() {
  return Object.keys(thirdPartyMaterializeMap()).sort()
}

export function designpowersThirdPartyRelativePaths() {
  return designpowersRelativePaths()
}

export function keptDesignRelativePaths() {
  return designOriginals.map((name) => `references/design/${name}`).sort()
}
