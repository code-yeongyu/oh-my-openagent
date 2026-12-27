import { userInfo } from "node:os"
import { dirname, join, posix, resolve } from "node:path"
import { toPosixPath } from "../internal/posix-path"
import { explicitAgentDir, resolveAgentDirOnly } from "./agent-dir-only"
import { DEFAULT_READ_FILE_SYSTEM, type OmoConfigEnv, type OmoConfigReadFileSystem } from "./types"

export type OmoConfigPathCandidate = {
  readonly path: string
  readonly scope: "project" | "user"
}

export type ResolveOmoConfigPathsOptions = {
  readonly cwd: string
  readonly env?: OmoConfigEnv
  readonly fileSystem?: OmoConfigReadFileSystem
  readonly platform?: NodeJS.Platform
}

export const MAX_PROJECT_CONFIG_DIRECTORY_DEPTH = 256

let accountHomeDir: string | undefined
function getAccountHomeDir(): string {
  accountHomeDir ??= userInfo().homedir
  return accountHomeDir
}

export function resolveHomeDir(env: OmoConfigEnv = process.env): string {
  const homeDir = env.HOME ?? env.USERPROFILE ?? process.cwd()
  return homeDir.startsWith("/") ? posix.resolve(homeDir) : toPosixPath(resolve(homeDir))
}

/**
 * The omo home in this package's posix form: `OMO_HOME` when set (omo#17049), else `<home>/.omo`. A local twin of
 * omoHomeDir (packages/utils/src/home-directory.ts): this core package keeps no workspace dependencies.
 */
export function resolveOmoHomeDir(env: OmoConfigEnv = process.env): string {
  const configured = env["OMO_HOME"]?.trim()
  if (!configured) return join(resolveHomeDir(env), ".omo")
  return configured.startsWith("/") ? posix.resolve(configured) : toPosixPath(resolve(configured))
}

export function resolveUserOmoConfigPath(env: OmoConfigEnv = process.env): string {
  return join(resolveUserOmoConfigDirectory(env), "omo.jsonc")
}

/**
 * The user layer's directory: `~/.omo`, or, for an engine run with its own agent directory under
 * `contextFiles.agentDirOnly` (omo#15455), that agent directory, so a separate assistant never takes prompt text or
 * routing from the owner's own omo config.
 */
export function resolveUserOmoConfigDirectory(env: OmoConfigEnv = process.env): string {
  const agentDir = explicitAgentDir(env)
  if (agentDir !== undefined && resolveAgentDirOnly({ env, agentDir })) return agentDir
  return resolveOmoHomeDir(env)
}

function detectUserOmoJsonPath(env: OmoConfigEnv, fileSystem: OmoConfigReadFileSystem): string {
  const configDir = resolveUserOmoConfigDirectory(env)
  const jsoncPath = join(configDir, "omo.jsonc")
  if (fileSystem.existsSync(jsoncPath)) return jsoncPath
  const jsonPath = join(configDir, "omo.json")
  return fileSystem.existsSync(jsonPath) ? jsonPath : jsoncPath
}

function isSymlinkedProjectPath(path: string, fileSystem: OmoConfigReadFileSystem): boolean {
  if (fileSystem.lstatSync === undefined || !fileSystem.existsSync(path)) return false
  try {
    return fileSystem.lstatSync(path).isSymbolicLink()
  } catch (error) {
    if (error instanceof Error) return true
    throw error
  }
}

function isLoadableProjectConfigFile(path: string, fileSystem: OmoConfigReadFileSystem): boolean {
  return fileSystem.existsSync(path) && !isSymlinkedProjectPath(path, fileSystem)
}

function detectOmoJsonPath(dir: string, fileSystem: OmoConfigReadFileSystem): string | null {
  const omoDir = join(dir, ".omo")
  if (isSymlinkedProjectPath(omoDir, fileSystem)) return null
  const jsoncPath = join(omoDir, "omo.jsonc")
  if (isLoadableProjectConfigFile(jsoncPath, fileSystem)) return jsoncPath
  const jsonPath = join(omoDir, "omo.json")
  return isLoadableProjectConfigFile(jsonPath, fileSystem) ? jsonPath : null
}

function realpathOrSelf(path: string, fileSystem: OmoConfigReadFileSystem): string {
  if (fileSystem.realpathSync === undefined) return path
  try {
    return fileSystem.realpathSync(path)
  } catch {
    return path
  }
}

export function findProjectConfigPathsFarthestFirst(
  cwd: string,
  homeDir: string,
  fileSystem: OmoConfigReadFileSystem,
  accountHomeDir: string = homeDir,
): readonly string[] {
  // process.cwd(), HOME, and the account home can disagree in symlink form
  // (/var vs /private/var), so compare real paths while returned candidates
  // keep the caller's path form.
  const startDir = resolve(cwd)
  const boundaryDirs = [...new Set([resolve(homeDir), resolve(accountHomeDir)])]
  const realBoundaryDirs = new Set(boundaryDirs.map((path) => realpathOrSelf(path, fileSystem)))
  const nearestFirst: string[] = []
  let currentDir = startDir

  for (let depth = 0; depth < MAX_PROJECT_CONFIG_DIRECTORY_DEPTH; depth += 1) {
    const isHomeDir = boundaryDirs.includes(currentDir) || realBoundaryDirs.has(realpathOrSelf(currentDir, fileSystem))
    // A home `.omo` is a user layer, so the walk must not also claim it as a project layer.
    const configPath = isHomeDir ? null : detectOmoJsonPath(currentDir, fileSystem)
    if (configPath !== null) nearestFirst.push(configPath)
    if (isHomeDir) break
    const parentDir = dirname(currentDir)
    if (parentDir === currentDir) break
    currentDir = parentDir
  }

  return nearestFirst.reverse()
}

export function resolveOmoConfigPaths(options: ResolveOmoConfigPathsOptions): readonly OmoConfigPathCandidate[] {
  const fileSystem = options.fileSystem ?? DEFAULT_READ_FILE_SYSTEM
  const env = options.env ?? process.env
  const userPath = detectUserOmoJsonPath(env, fileSystem)
  const projectPaths = findProjectConfigPathsFarthestFirst(
    options.cwd,
    resolveHomeDir(env),
    fileSystem,
    getAccountHomeDir(),
  )
  return [
    { path: userPath, scope: "user" },
    ...projectPaths.map((path): OmoConfigPathCandidate => ({ path, scope: "project" })),
  ]
}
