import type { AllowlistEntry } from "./no-raw-tls-client-scan"

// Reviewed allowlist. Each entry pins one exact call: the repo-relative
// file, the detected call's normalized text (whitespace collapsed outside
// string literals, exactly as the failure message prints it), the expected
// occurrence count, and a one-line reason stating where the host comes
// from. A reason is valid only if the host reaches TLS through a URL parse
// - new URL(...).hostname, or an API such as https.get(urlString) /
// http2.connect(authority) that parses its argument - or is a literal.
// Adding or editing an entry is a reviewed act: name the host provenance
// and reference senpi#3078.
// Known limits: createRequire through namespace/default module imports or
// require("node:module") chains; require.apply, require aliases/sequence calls;
// detached getBuiltinModule aliases/.call; variable Bun keys; globalThis Bun
// destructuring; variable/const-folded module specifiers; Reflect.get(Bun, "connect").
// This is a regression guard, not a complete data-flow or evasion detector.
export const ALLOWLIST: readonly AllowlistEntry[] = [
  ...["omo-codex", "omo-senpi"].flatMap((edition) =>
    ["https", "tls"].map((module) => ({
      file: `packages/${edition}/plugin/skills/browser/runtime/omowright/index.js`,
      call: `__require("${module}")`,
      count: 1,
      reason:
        "bundled ws@8.21.3 acquisition: request options and tls.connect(options) derive host/servername from new URL(address).hostname; the connector call remains independently pinned (omowright#40, senpi#3078).",
    })),
  ),
  {
    file: "packages/omo-native/trust-acquisition.ts",
    call: 'import { getCACertificates} from "node:tls"',
    count: 1,
    reason:
      'no connection and no host: the launcher trust importer reads getCACertificates("bundled") only to pass Bun\'s compiled-in roots to the Windows trust helper on stdin (#10762, design 4.2); it never calls connect, createConnection, TLSSocket, createSecureContext or checkServerIdentity (senpi#3078).',
  },
  {
    file: "packages/omo-native/trust-stage.ts",
    call: 'import { getCACertificates} from "node:tls"',
    count: 1,
    reason:
      'no connection and no host: the launcher trust stage reads getCACertificates("extra"), Bun\'s own parse of the native NODE_EXTRA_CA_CERTS, to compare the loaded set at adoption and capture user extras (#10762, design 5.2, 5.9); it never calls connect, createConnection, TLSSocket, createSecureContext or checkServerIdentity (senpi#3078).',
  },
  {
    file: "packages/omo-codex/plugin/scripts/auto-update-release-notes.mjs",
    call: 'import { get as httpsGet } from "node:https"',
    count: 1,
    reason:
      "this acquisition supplies the single pinned httpsGet(url, ...) call below; https.get parses the literal api.github.com authority before TLS (senpi#3078).",
  },
  {
    file: "packages/omo-codex/plugin/scripts/auto-update-release-notes.mjs",
    call: 'httpsGet(url, { headers: { Accept: "application/vnd.github+json", "User-Agent": "lazycodex-auto-update", }, }, (response) => { if (response.statusCode !== 200) { response.resume(); resolve(undefined); return; } let body = ""; response.setEncoding("utf8"); response.on("data", (chunk) => { body += chunk; if (body.length > 128_000) request.destroy(); }); response.on("end", () => { try { const parsed = JSON.parse(body); resolve(typeof parsed.body === "string" && parsed.body.trim() ? truncateReleaseNotes(parsed.body) : undefined); } catch (error) { if (error instanceof Error) { resolve(undefined); return; } throw error; } }); })',
    count: 1,
    reason:
      "the only outbound call; the url argument is the api.github.com template prefix built in fetchGithubReleaseNotes (repo and version interpolate into the path, not the host) and https.get URL-parses it before TLS (senpi#3078).",
  },
  {
    file: "packages/omo-codex/plugin/skills/browser/runtime/omowright/index.js",
    call: "tls.connect(options)",
    count: 1,
    reason:
      "bundled ws@8.21.3 WebSocket client: host and servername come from new URL(address).hostname (ws/lib/websocket.js:703-758,1083-1090); verified on Bun 1.4.2 in omowright#40",
  },
  {
    file: "packages/omo-senpi/plugin/skills/browser/runtime/omowright/index.js",
    call: "tls.connect(options)",
    count: 1,
    reason:
      "bundled ws@8.21.3 WebSocket client: host and servername come from new URL(address).hostname (ws/lib/websocket.js:703-758,1083-1090); verified on Bun 1.4.2 in omowright#40",
  },
  {
    file: "packages/utils/src/runtime/spawn.ts",
    call: "runtime.Bun",
    count: 1,
    bundles: [
      "packages/omo-codex/scripts/install-dist/install-local.mjs",
      "packages/omo-native/bin/lib/omo-sdk.generated.js",
      "packages/omo-native/bin/lib/service-auth.generated.js",
      "packages/omo-senpi/plugin/extensions/omo.js",
    ],
    reason:
      "getBunRuntime() returns the runtime global; it is not exported and every caller uses the result for spawn or spawnSync only (script/no-raw-tls-client-runtime-getter.test.ts holds that); no client member is reached",
  },
  {
    file: "packages/omo-native/remote-bootstrap.ts",
    call: "bun",
    count: 1,
    bundles: [
      "packages/omo-native/bin/lib/omo-sdk.generated.js",
      "packages/omo-native/bin/lib/service-auth.generated.js",
    ],
    reason:
      'the runtime global read reflectively and passed to Reflect.get(bun, "embeddedFiles"): a member read of embeddedFiles to detect a compiled binary; no client member is reached',
  },
  ...["accounts-closed", "cli-keystore", "closed-device-login", "state-file-cli"].map((fixture) => ({
    file: `packages/omo-opencode/src/cli/service-auth/${fixture}.fixture.ts`,
    call: "Bun",
    count: 1,
    reason:
      'test stub of the secrets store: Object.defineProperty(Bun, "secrets", ...); the argument is the object being patched, not handed to a client',
  })),
  {
    file: "packages/omo-senpi/plugin/extensions/omo-telemetry-otlp.js",
    call: "globalThis.Bun",
    count: 1,
    reason:
      "truthiness test inside a condition of a bundled dependency's BigInt check; the value is not bound or passed",
  },
]

export const OFFENDER_GUIDANCE = [
  "Shipped source must not gain raw TLS/HTTPS client calls.",
  "Bun before 1.4.3 carries CVE-2026-48618 (senpi#3078), and users may still run it:",
  "its TLS hostname check accepts look-alike-dot hosts. We are safe only because every shipped",
  "outbound TLS path reaches its host through a URL parse - new URL() normalizes",
  "the dots, and APIs like https.get(urlString)/http2.connect(authority) parse",
  "their argument. If this call's host provably does the same, or is a literal,",
  "add a reviewed entry to ALLOWLIST in",
  "script/no-raw-tls-client-allowlist.ts:",
  '    { file: "<path>", call: "<exact normalized call text>", count: <n>, reason: "<host provenance>" },',
  "Otherwise route the request through fetch(), which parses the URL.",
].join("\n")

export const STALE_GUIDANCE =
  "Every allowlist entry must match the shipped tree: file scanned, normalized call text found, occurrence count exact, reason present."
