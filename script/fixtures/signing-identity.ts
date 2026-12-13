import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * A throwaway self-signed identity packed as a real .p12, the shape of the CSC_LINK secret. The signing script parses
 * the .p12 with openssl before importing it (#16569), so its tests need real PKCS#12 bytes, not a placeholder.
 */
export function testSigningIdentity(dir: string, password: string): { readonly cscLink: string } {
  const key = join(dir, "test-identity-key.pem")
  const cert = join(dir, "test-identity-cert.pem")
  const p12 = join(dir, "test-identity.p12")
  const openssl = (args: readonly string[]) => {
    const result = spawnSync("openssl", args, { encoding: "utf8" })
    if (result.status !== 0) throw new Error(`openssl ${args[0]} failed: ${result.stderr}`)
  }
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-subj", "/CN=test", "-days", "1"])
  openssl(["pkcs12", "-export", "-inkey", key, "-in", cert, "-passout", `pass:${password}`, "-out", p12])
  return { cscLink: readFileSync(p12).toString("base64") }
}
