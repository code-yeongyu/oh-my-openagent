import { afterEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AGENTS_DIRNAME, MEMORY_ROOT_ENV_VAR, REPO_DIRNAME, RUNTIME_DIRNAME } from "./layout"
import { resolveAutoIdentity, resolveMemoryIdentity, shortHash } from "./resolve"

// #15916: a host whose HOME is a symlink hands the resolver the physical (symlink-resolved) cwd,
// while every other host of the account hashes the logical path under HOME.

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface SymlinkedHome {
  readonly base: string
  readonly home: string
  readonly realHome: string
  readonly env: Record<string, string>
  readonly agentsDir: string
}

function symlinkedHome(): SymlinkedHome {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "memory-symlink-home-")))
  roots.push(base)
  const realHome = join(base, "data", "home")
  mkdirSync(join(realHome, "work", "proj"), { recursive: true })
  const home = join(base, "home")
  symlinkSync(realHome, home, "junction")
  const memoryRoot = join(base, "memory")
  const env = { HOME: home, USERPROFILE: home, [MEMORY_ROOT_ENV_VAR]: memoryRoot }
  return { base, home, realHome, env, agentsDir: join(memoryRoot, AGENTS_DIRNAME) }
}

describe("resolveAutoIdentity with a symlinked HOME (#15916)", () => {
  it("#given a workspace under a symlinked HOME #when resolved from its physical path #then it binds the logical path's id", () => {
    // given
    const h = symlinkedHome()
    const logical = join(h.home, "work", "proj")
    // when
    const physical = resolveAutoIdentity(join(h.realHome, "work", "proj"), h.env)
    const spelledLogically = resolveAutoIdentity(logical, h.env)
    // then
    expect(physical.id).toBe(`proj-${shortHash(logical)}`)
    expect(spelledLogically.id).toBe(physical.id)
  })

  it("#given the physical home itself as cwd #when resolved #then it binds the logical HOME's id", () => {
    const h = symlinkedHome()
    expect(resolveMemoryIdentity("auto", h.realHome, h.env).id).toBe(resolveMemoryIdentity("auto", h.home, h.env).id)
  })

  it("#given two different workspaces under the real home and one outside it #when resolved #then every id stays distinct", () => {
    // given
    const h = symlinkedHome()
    mkdirSync(join(h.realHome, "work", "other"), { recursive: true })
    const outside = join(h.base, "data", "work", "proj")
    mkdirSync(outside, { recursive: true })
    // when
    const ids = [join(h.realHome, "work", "proj"), join(h.realHome, "work", "other"), outside].map(
      (cwd) => resolveAutoIdentity(cwd, h.env).id,
    )
    // then
    expect(new Set(ids).size).toBe(3)
    expect(ids[2]).toBe(`proj-${shortHash(outside)}`)
  })

  it("#given a symlinked workspace outside HOME #when resolved from its physical path #then the id is the physical path's, as before", () => {
    // given
    const h = symlinkedHome()
    const target = join(h.base, "mnt", "proj")
    mkdirSync(target, { recursive: true })
    symlinkSync(target, join(h.home, "linked"), "junction")
    // when
    const identity = resolveAutoIdentity(target, h.env)
    // then
    expect(identity.id).toBe(`proj-${shortHash(target)}`)
  })

  it("#given a HOME that is not a symlink #when a workspace under it resolves #then the id is unchanged", () => {
    const h = symlinkedHome()
    const cwd = join(h.realHome, "work", "proj")
    const env = { ...h.env, HOME: h.realHome, USERPROFILE: h.realHome }
    expect(resolveAutoIdentity(cwd, env).id).toBe(`proj-${shortHash(cwd)}`)
  })

  it("#given a stray physical-path id holding only runtime files #when resolved #then the canonical id is bound and the stray is left in place", () => {
    // given
    const h = symlinkedHome()
    const physical = join(h.realHome, "work", "proj")
    const strayRuntime = join(h.agentsDir, `proj-${shortHash(physical)}`, RUNTIME_DIRNAME)
    mkdirSync(strayRuntime, { recursive: true })
    // when
    const identity = resolveAutoIdentity(physical, h.env)
    // then
    expect(identity.id).toBe(`proj-${shortHash(join(h.home, "work", "proj"))}`)
    expect(identity.canonicalId).toBeUndefined()
    expect(realpathSync(strayRuntime)).toBe(strayRuntime)
  })

  it("#given both a synced canonical id and a stray physical id #when resolved #then the canonical id wins", () => {
    const h = symlinkedHome()
    const physical = join(h.realHome, "work", "proj")
    const canonicalId = `proj-${shortHash(join(h.home, "work", "proj"))}`
    mkdirSync(join(h.agentsDir, canonicalId, REPO_DIRNAME), { recursive: true })
    mkdirSync(join(h.agentsDir, `proj-${shortHash(physical)}`, REPO_DIRNAME), { recursive: true })
    expect(resolveAutoIdentity(physical, h.env).id).toBe(canonicalId)
  })

  it("#given only an old physical id with a memory repo #when resolved #then that id is kept and the canonical id is named", () => {
    // given
    const h = symlinkedHome()
    const physical = join(h.realHome, "work", "proj")
    const oldId = `proj-${shortHash(physical)}`
    mkdirSync(join(h.agentsDir, oldId, REPO_DIRNAME), { recursive: true })
    // when
    const identity = resolveAutoIdentity(physical, h.env)
    // then
    expect(identity.id).toBe(oldId)
    expect(identity.paths.repo).toBe(join(h.agentsDir, oldId, REPO_DIRNAME))
    expect(identity.canonicalId).toBe(`proj-${shortHash(join(h.home, "work", "proj"))}`)
  })
})
