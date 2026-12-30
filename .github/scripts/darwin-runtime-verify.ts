import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { TEAM_ID } from "../workflows/operator-darwin-verify.ts"

// Thin and universal Mach-O headers, 32/64 bit in both byte orders. Helpers can have no suffix or execute bit.
const magic = new Set(["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"])

export async function verifyRuntime(root: string, verify: (file: string) => void) {
  let checked = 0
  for (const path of new Bun.Glob("**/*").scanSync({ cwd: root, dot: true, onlyFiles: true })) {
    const file = join(root, path)
    const header = await Bun.file(file).slice(0, 4).arrayBuffer()
    if (!magic.has(Buffer.from(header).toString("hex"))) continue
    verify(file)
    checked++
  }
  if (!checked) throw new Error("No Mach-O files in the unpacked runtime")
  console.log(`Verified ${checked} Mach-O files for team ${TEAM_ID}`)
}

if (import.meta.main) {
  const root = process.argv[2]
  if (!root) throw new Error("Expected the unpacked runtime directory")
  const requirement = `anchor apple generic and certificate leaf[subject.OU] = "${TEAM_ID}" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists`
  await verifyRuntime(root, (file) => {
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--all-architectures", "-R", "=" + requirement, file], {
      stdio: "inherit",
    })
  })
}
