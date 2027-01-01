import { afterEach, expect, spyOn, test } from "bun:test"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as fs from "../fs/resilient"
import { getPidLiveness } from "../locks/process-identity"
import { cleanupLinkFixtures, git } from "./completion-links.test-support"
import { saveFixtures } from "./worktree-save.test-support"

afterEach(cleanupLinkFixtures)
const setup = saveFixtures()

for (const stage of ["checkout", "input", "index", "locked", "published"] as const) {
  test(`#given a publisher killed after creating the ${stage} files #when the next writer saves #then only abandoned scratch files disappear`, async () => {
    const { root, tree, validated, writer, run } = await setup("append")
    const common = join(root, ".git")
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
      import {withLock,createLockRecord,memoryWriterLockPath} from "../locks"
      import {publish} from "./worktree-publication"
      import {createNodeGitExec} from "../git/exec"
      import {readdirSync,writeFileSync} from "node:fs"
      import {join} from "node:path"
      const [dir,head,commit,stage]=process.argv.slice(1)
      const common=join(dir,".git")
      const stop=()=>{
        writeFileSync(join(dir,"..","stopped"),stage)
        process.kill(process.pid,"SIGKILL")
      }
      const exec=createNodeGitExec()
      const tree={parent:{dir},commonConfigPath:join(common,"config"),
      exec:{async run(args,options){
        const result=await exec.run(args,options)
        if(stage==="published" && args.includes("update-ref") && result.code===0)stop()
        return result
      }},
      afterPublicationWrite(){
        const names=readdirSync(common)
        const scratch=names.find(name=>name.startsWith("omo-checkout-"))
        const reached=stage==="checkout"?scratch&&readdirSync(join(common,scratch)).length:
          stage==="input"?names.some(n=>n.startsWith("omo-index-")&&n.endsWith(".input")):
          stage==="index"?names.some(n=>n.startsWith("omo-index-")&&!n.endsWith(".input")):
          stage==="locked"&&names.includes("index.lock")
        if(reached)stop()
      }}
      await withLock(memoryWriterLockPath(join(dir,"../runtime/locks")),await createLockRecord("publisher"),()=>
        publish(tree,{head,commit},{attempts:1,delayMs:0,sleep:async()=>{}},false,"run-1",async()=>false))
    `,
        root,
        tree.baseSha,
        validated.tipSha,
        stage,
      ],
      { cwd: import.meta.dir, stdio: ["ignore", "ignore", "inherit"], timeout: 15000 },
    )
    await once(child, "exit")
    if (!child.pid) throw new Error("The publisher did not start")
    expect(getPidLiveness(child.pid)).toBe("dead")
    expect(readFileSync(join(root, "..", "stopped"), "utf8")).toBe(stage)
    const leftovers = readdirSync(common).filter((name) => /^omo-(checkout|index)-/.test(name))
    expect(leftovers).toHaveLength({ checkout: 1, input: 2, index: 3, locked: 2, published: 2 }[stage])
    const foreign = join(common, "omo-index-" + randomUUID() + ".save")
    const outside = join(root, "..", "foreign")
    mkdirSync(outside)
    writeFileSync(join(outside, "note"), "mine")
    writeFileSync(foreign, "mine")
    const lookalike = join(common, "omo-checkout-" + "0".repeat(36))
    mkdirSync(lookalike)
    const link = join(common, "omo-checkout-" + randomUUID())
    symlinkSync(outside, link, "junction")
    const scratch = leftovers.find((name) => name.startsWith("omo-checkout-"))
    if (!scratch) throw new Error("Missing interrupted checkout")
    symlinkSync(outside, join(common, scratch, "nested"), "junction")

    expect(await writer(() => run())).toMatchObject({ outcome: "merged" })
    expect(leftovers.filter((name) => existsSync(join(common, name)))).toEqual([])
    expect(readFileSync(foreign, "utf8")).toBe("mine")
    expect(existsSync(lookalike)).toBe(true)
    expect(readFileSync(join(link, "note"), "utf8")).toBe("mine")
    expect(await git(root, "status", "--porcelain")).toBe("")
  })
}

test("#given a leftover that cannot be removed #when saving #then the writer still publishes", async () => {
  const { root, run, writer } = await setup("append")
  const scratch = join(root, ".git", "omo-checkout-" + randomUUID())
  mkdirSync(scratch)
  const remove = fs.rm
  const spy = spyOn(fs, "rm").mockImplementation(async (path, options) => {
    if (path === scratch) throw new Error("busy")
    return remove(path, options)
  })
  try {
    expect(await writer(() => run())).toMatchObject({ outcome: "merged" })
    expect(spy.mock.calls.some(([path]) => path === scratch)).toBe(true)
    expect(existsSync(scratch)).toBe(true)
  } finally {
    spy.mockRestore()
  }
})
