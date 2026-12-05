import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// A fresh owner-only state dir per test, removed by the returned cleanup.
export function stateDirFixture(): { readonly make: () => string; readonly cleanup: () => void } {
  const dirs: string[] = []
  return {
    make: () => {
      const dir = mkdtempSync(join(tmpdir(), "dsc-topic-"))
      chmodSync(dir, 0o700)
      dirs.push(dir)
      return dir
    },
    cleanup: () => {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    },
  }
}

// One inbox line exactly as the device service appends it for mesh.message.
export const inboxLine = (seq: number, topic: string, body: unknown): string =>
  `${JSON.stringify({ seq, topic, atMs: 1_700_000_000_000 + seq, principal: { kind: "remote-device", id: "dev-peer" }, body })}\n`

// Resolves with the value `subscribe` hands its callback, or fails naming what never arrived within `ms`.
export function within<T>(ms: number, what: string, subscribe: (resolve: (value: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`waited ${ms} ms for ${what}, it never arrived`)), ms)
    subscribe((value) => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}
