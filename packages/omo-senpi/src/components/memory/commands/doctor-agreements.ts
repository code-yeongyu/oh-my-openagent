import {
  AGREEMENTS_LOG_FILE,
  EPISODES_FILENAME,
  AGREEMENTS_PATH,
  decodeLedgerBytes,
  parseLog,
  pictureDiagnostics,
} from "@oh-my-opencode/memory-core"
import { readdir } from "@oh-my-opencode/memory-core/fs"
import { readAgreementFile } from "./agreement-files"
import type { DoctorCheck } from "./doctor-checks"

export async function checkAgreementLog(repoDir: string): Promise<DoctorCheck | undefined> {
  const name = AGREEMENTS_LOG_FILE
  try {
    const data = await readAgreementFile(repoDir, name)
    if (!data) return undefined
    const text = decodeLedgerBytes(data)
    const { bad } = parseLog(text)
    if (text && !text.endsWith("\n")) {
      const last = text.split("\n").length
      if (bad.at(-1) !== last) bad.push(last)
    }
    if (!bad.length) return undefined
    return { name, level: "warn", detail: "Invalid or unknown operations on lines " + bad.join(", ") }
  } catch {
    return { name, level: "fail", detail: "Cannot read the agreement log as a regular file." }
  }
}

export async function checkAgreementPicture(repoDir: string): Promise<DoctorCheck | undefined> {
  const name = AGREEMENTS_PATH
  try {
    const data = await readAgreementFile(repoDir, name)
    if (!data) return undefined
    const bad = pictureDiagnostics(decodeLedgerBytes(data))
    if (!bad.length) return undefined
    return { name, level: "warn", detail: "Damaged header or agreement rows on lines " + bad.join(", ") }
  } catch {
    return { name, level: "fail", detail: "Cannot read the agreement picture as a regular file." }
  }
}

export async function checkDamagedEpisodes(dir: string): Promise<DoctorCheck[]> {
  try {
    const files = await readdir(dir)
    return files
      .filter((name) => name.startsWith(EPISODES_FILENAME + ".damaged-"))
      .map((name) => ({
        name,
        level: "warn",
        detail: "Saved damaged agreement notices record. Previously shown notices may repeat.",
      }))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    return [{ name: EPISODES_FILENAME, level: "fail", detail: "Cannot read the agreement notices directory." }]
  }
}
