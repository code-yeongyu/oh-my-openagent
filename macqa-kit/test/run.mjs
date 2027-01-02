import { main } from "../kit.mjs"
import { attempts } from "../lib/store.mjs"

export async function kit(mac, ...argv) {
  const said = []
  const env = { OMO_COMPUTER_QA_SESSION: "1", HOME: mac.root, ...mac.env }
  const deps = { platform: "darwin", env, releaseHost: mac.releaseHost, names: ["qa-mac"], tools: mac.tools, browsers: [{ name: "Fakari", path: mac.bin }], say: (line) => said.push(line) }
  const code = await main([...argv, "--host", "qa-mac", "--bin", mac.bin, "--out", mac.out], deps)
  return { code, said: said.join("\n") }
}
export const last = (mac, id) => attempts(mac.out, "rows", id).at(-1)
