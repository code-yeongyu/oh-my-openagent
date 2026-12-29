type GitRun = (args: readonly string[]) => string
export declare function readBlobs(specs: readonly string[]): ReadonlyMap<string, string>
export declare function treeAt(
  rev: string,
  run?: GitRun,
): ReadonlyMap<string, { readonly mode: string; readonly type: string; readonly oid: string }>
export declare function commitAt(
  rev: string,
  run?: GitRun,
): { readonly tree: string; readonly parents: readonly string[] }
export declare function changesBetween(
  base: string,
  head: string,
  run?: GitRun,
): { readonly status: "A" | "D" | "M" | "T"; readonly path: string }[]
export declare const RELEASE_SCHEMA_FILES: readonly ["assets/omo.schema.json", "assets/oh-my-opencode.schema.json"]
export declare const REGENERABLE_DEV_ARTIFACTS: readonly string[]
export declare function isRegenerableDevArtifact(path: string): boolean
export declare function legacyReleaseArtifactPaths(
  pin: string,
  candidates?: readonly string[],
  run?: GitRun,
): ReadonlySet<string>
export declare function isReleaseSchemaPath(path: string): boolean
export declare function isReleaseStatePath(path: string): boolean
export declare function isGeneratedReleasePath(path: string): boolean
export declare function isVersionStampedPath(path: string): boolean
export declare function isReleaseNotesPath(path: string): boolean
export declare function versionRefusals(pin: string, stamp: string, version: string, nativeVersion: string): string[]
export declare function stampRefusals(base: string, head: string): string[]
export declare function wrapperPinRefusals(
  manifest: { readonly version?: string; readonly dependencies?: Readonly<Record<string, string>> },
  version: string,
): string[]
export declare function olderLandingRefusals(
  base: string,
  head: string,
  projection: { older: boolean; remaining: readonly string[]; coverage: readonly unknown[] },
): string[]
