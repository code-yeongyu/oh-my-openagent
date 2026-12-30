import { dirname, join, posix, relative, resolve } from "node:path"

import { omoHomeDir } from "@oh-my-opencode/utils/home-directory"

export interface WalkDirectory {
  readonly directory: string
  readonly distance: number
}

/** A user rule dir under the home; `.omo/rules` lives in the omo home, which OMO_HOME relocates (#17049). */
export function userHomeRuleDirectory(homeDirectory: string, ruleSubdir: string): string {
  return ruleSubdir === ".omo/rules"
    ? join(omoHomeDir(process.env, homeDirectory), "rules")
    : join(homeDirectory, ruleSubdir)
}

export function getWalkDirectories(projectRoot: string, targetFile: string | null): WalkDirectory[] {
  if (targetFile === null) {
    return [{ directory: projectRoot, distance: 0 }]
  }

  const startDirectory = dirname(resolve(targetFile))
  if (!isSameOrChildPath(startDirectory, projectRoot)) {
    return [{ directory: projectRoot, distance: 0 }]
  }

  const walkDirectories: WalkDirectory[] = []
  let currentDirectory = startDirectory
  let distance = 0

  while (true) {
    walkDirectories.push({ directory: currentDirectory, distance })
    if (currentDirectory === projectRoot) {
      break
    }

    const parentDirectory = dirname(currentDirectory)
    if (parentDirectory === currentDirectory) {
      break
    }

    currentDirectory = parentDirectory
    distance += 1
  }

  return walkDirectories
}

export function toRelativePath(rootDirectory: string, filePath: string): string {
  return posix.normalize(relative(rootDirectory, filePath).replace(/\\/g, "/"))
}

function isSameOrChildPath(childPath: string, parentPath: string): boolean {
  const childRelativePath = relative(parentPath, childPath)
  return childRelativePath === "" || (!childRelativePath.startsWith("..") && !childRelativePath.startsWith("/"))
}
