let fileInode = 1
let fileSize = 1
let fileMtime = 1
let releaseAt = 0
let cacheInode = 0
let cacheOffset = 0
let cacheMtime = 0
let cacheKnowsRelease = false
let ops = 0
let truncated = false
let missedRelease = false
let redundantRead = false

export function appendPlain() {
  if (ops >= 4 || fileSize >= 3 || truncated) return
  fileSize++
  fileMtime++
  ops++
}

export function appendRelease() {
  if (ops >= 4 || fileSize >= 3 || releaseAt > 0 || truncated) return
  fileSize++
  fileMtime++
  releaseAt = fileSize
  ops++
}

export function replaceFile() {
  if (ops >= 4 || fileInode >= 2) return
  fileInode++
  fileSize = 1
  fileMtime++
  releaseAt = 1
  truncated = false
  ops++
}

export function truncateRewrite() {
  if (ops >= 4 || cacheOffset === 0 || truncated) return
  fileSize = 1
  fileMtime++
  releaseAt = 1
  truncated = true
  ops++
}

export function sweep() {
  if (ops >= 5) return
  const unchanged = cacheInode === fileInode && cacheOffset === fileSize && cacheMtime === fileMtime
  if (unchanged) {
    if (releaseAt > 0 && !cacheKnowsRelease) missedRelease = true
    ops++
    return
  }
  if (cacheInode === fileInode && cacheOffset === fileSize && cacheMtime === fileMtime) {
    redundantRead = true
  }
  const rescanAll =
    cacheInode !== fileInode || fileSize < cacheOffset || (fileSize === cacheOffset && cacheMtime !== fileMtime)
  if (rescanAll) {
    cacheInode = fileInode
    cacheOffset = fileSize
    cacheMtime = fileMtime
    cacheKnowsRelease = releaseAt > 0 && releaseAt <= fileSize
    truncated = false
  } else {
    const tailHasRelease = releaseAt > cacheOffset && releaseAt <= fileSize
    cacheKnowsRelease = cacheKnowsRelease || tailHasRelease
    cacheOffset = fileSize
    cacheMtime = fileMtime
  }
  if (releaseAt > 0 && !cacheKnowsRelease) missedRelease = true
  ops++
}

export const neverMissesRelease = () => !missedRelease
export const noRedundantRead = () => !redundantRead
