import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { daemonLaunchProfileId } from "./launch-options"
import { readDaemonLaunchSpec } from "./launch-spec"

/**
 * Two ensures that read the SAME spec file must agree on the launch profile, or the second one
 * decides the running host is foreign and hands the socket over mid-flight. The compiled entry
 * reaches the spec through a symlinked prefix while the in-process runner sees the real path.
 */
// The document the plugin build ships, byte for byte, so the reader's schema is the real one.
const SPEC =
  '{\n  "spec_version": 1,\n  "core": {\n    "session_runtime": "in-process",\n    "multi_session": true,\n    "extensions": [\n      ".",\n      "./extensions/omo-member.js"\n    ]\n  },\n  "tunables": {\n    "idleExitMs": 900000,\n    "coldStart": "transient"\n  },\n  "env": {\n    "OMO_NATIVE": "1"\n  }\n}'

describe("daemonLaunchProfileId", () => {
  test("#given one spec reached through a symlink and through its real path #when both profile ids are computed #then they are identical", () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "dh-profile-"))
    try {
      const real = join(root, "real", "plugin")
      mkdirSync(join(real, "extensions"), { recursive: true })
      writeFileSync(join(real, "daemon-launch-spec.json"), SPEC)
      // The reader refuses a group-writable spec, so the mode must not depend on the runner's umask.
      chmodSync(join(real, "daemon-launch-spec.json"), 0o644)
      // The reader refuses a spec whose extensions are not on disk.
      writeFileSync(join(real, "extensions", "omo-member.js"), "export {}\n")
      symlinkSync(join(root, "real"), join(root, "link"))
      const viaLink = join(root, "link", "plugin", "daemon-launch-spec.json")
      const viaReal = join(realpathSync(real), "daemon-launch-spec.json")

      // when
      const fromLink = daemonLaunchProfileId(readDaemonLaunchSpec(viaLink), viaLink)
      const fromReal = daemonLaunchProfileId(readDaemonLaunchSpec(viaReal), viaReal)

      // then
      expect(fromLink).toBe(fromReal)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // omo#8975: an isolated task host and a discovering one must never share a profile, or an ensure would reuse the wrong one.
  test("#given two specs that differ only by core.no_extensions #when their profile ids are computed #then they differ", () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "dh-profile-iso-"))
    try {
      const ids = [false, true].map((isolated) => {
        const dir = join(root, isolated ? "isolated" : "discovering")
        mkdirSync(join(dir, "extensions"), { recursive: true })
        writeFileSync(join(dir, "extensions", "omo-member.js"), "export {}\n")
        const spec = JSON.parse(SPEC) as { core: Record<string, unknown> }
        if (isolated) spec.core["no_extensions"] = true
        const path = join(dir, "daemon-launch-spec.json")
        writeFileSync(path, JSON.stringify(spec))
        chmodSync(path, 0o644)
        // Both resolve to the same absolute extension roots, so only no_extensions can tell them apart.
        return daemonLaunchProfileId(readDaemonLaunchSpec(path), join(root, "daemon-launch-spec.json"))
      })

      // then
      expect(ids[0]).not.toBe(ids[1])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
