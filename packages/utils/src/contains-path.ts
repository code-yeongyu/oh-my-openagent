import { existsSync, realpathSync } from "fs"
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "path"

function findNearestExistingAncestor(resolvedPath: string): string {
  let candidatePath = resolvedPath

  while (!existsSync(candidatePath)) {
    const parentPath = dirname(candidatePath)

    if (parentPath === candidatePath) {
      return candidatePath
    }

    candidatePath = parentPath
  }

  return candidatePath
}

function realpathNativeOrFallback(pathToNormalize: string): string {
  try {
    return realpathSync.native(pathToNormalize)
  } catch {
    return pathToNormalize
  }
}

function toCanonicalPath(pathToNormalize: string): string {
  const resolvedPath = resolve(pathToNormalize)

  if (existsSync(resolvedPath)) {
    return normalize(realpathNativeOrFallback(resolvedPath))
  }

  const nearestExistingAncestor = findNearestExistingAncestor(resolvedPath)
  const canonicalAncestor = existsSync(nearestExistingAncestor)
    ? realpathNativeOrFallback(nearestExistingAncestor)
    : nearestExistingAncestor
  const relativePathFromAncestor = relative(nearestExistingAncestor, resolvedPath)

  return normalize(join(canonicalAncestor, relativePathFromAncestor || basename(resolvedPath)))
}

export function containsPath(rootPath: string, candidatePath: string): boolean {
  const canonicalRootPath = toCanonicalPath(rootPath)
  const canonicalCandidatePath = toCanonicalPath(candidatePath)
  const relativePath = relative(canonicalRootPath, canonicalCandidatePath)

  const escapesRoot = relativePath === ".." || relativePath.startsWith(`..${sep}`)

  return relativePath === "" || (!escapesRoot && !isAbsolute(relativePath))
}

export function isWithinProject(candidatePath: string, projectRoot: string): boolean {
  return containsPath(projectRoot, candidatePath)
}
