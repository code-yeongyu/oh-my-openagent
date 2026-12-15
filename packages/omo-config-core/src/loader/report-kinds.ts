// The diagnostic kinds and source scopes a config load reports, alone so a published type can name them without the
// loader's implementation (omo-ai's SDK config status, #15641).
export type OmoConfigDiagnosticKind =
  "deprecated-keys" | "invalid-value" | "parse" | "profile" | "read" | "unknown-keys" | "validation"

export type OmoConfigSourceScope = "project" | "user"
