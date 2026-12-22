// Vendored from sisyphuslabs/omo-relay-daemon@dbc3ff7841c93b901476842f242d4bc9fb711604 packages/local-api/src/approval-families.ts
// #1295: the side-effecting tool families of a hosted agent's calls that run on this device, and the owner's mode for
// each (`deny` refuses, `prompt` asks on this device only, `allow` runs). A family with no stored mode is `deny`.
export const HAND_LINK_FAMILIES = [
  "shell",
  "eval",
  "write",
  "ui_control",
  "threads",
  "agents",
  "mcp",
  "network",
  "other",
] as const;
export type HandLinkFamily = (typeof HAND_LINK_FAMILIES)[number];
export const HAND_LINK_MODES = ["deny", "prompt", "allow"] as const;
export type HandLinkMode = (typeof HAND_LINK_MODES)[number];
