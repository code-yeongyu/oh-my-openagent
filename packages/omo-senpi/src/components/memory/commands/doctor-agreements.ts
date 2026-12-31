import { AGREEMENTS_LOG_FILE, parseLog } from "@oh-my-opencode/memory-core"
import { readAgreementFile } from "./agreement-files"
import type { DoctorCheck } from "./doctor-checks"

export async function checkAgreementLog(repoDir: string): Promise<DoctorCheck | undefined> {
  const name = AGREEMENTS_LOG_FILE
  try {
    const data = await readAgreementFile(repoDir, name)
    if (!data) return undefined
    const text = data.toString()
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
