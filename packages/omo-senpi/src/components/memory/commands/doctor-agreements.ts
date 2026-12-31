import {
  AGREEMENTS_LOG_FILE,
  AGREEMENTS_PATH,
  decodeLedgerBytes,
  parseLog,
  ended,
  projectAgreements,
  takeOver,
  pictureDiagnostics,
} from "@oh-my-opencode/memory-core"
import { readAgreementFile } from "./agreement-files"
import type { DoctorCheck } from "./doctor-checks"

export async function checkAgreements(repoDir: string, now: number): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = []
  const read = async (name: typeof AGREEMENTS_LOG_FILE | typeof AGREEMENTS_PATH, kind: string) => {
    try {
      const data = await readAgreementFile(repoDir, name)
      return data && decodeLedgerBytes(data)
    } catch {
      checks.push({ name, level: "fail", detail: `Cannot read the agreement ${kind} as a regular file.` })
      return undefined
    }
  }
  const log = await read(AGREEMENTS_LOG_FILE, "log")
  const picture = await read(AGREEMENTS_PATH, "picture")
  const { bad, ops } = parseLog(log ?? "")
  if (log && !log.endsWith("\n")) {
    const last = log.split("\n").length
    if (bad.at(-1) !== last) bad.push(last)
  }
  if (bad.length)
    checks.push({
      name: AGREEMENTS_LOG_FILE,
      level: "warn",
      detail: "Invalid or unknown operations on lines " + bad.join(", "),
    })
  if (picture) {
    const damaged = pictureDiagnostics(picture)
    if (damaged.length)
      checks.push({
        name: AGREEMENTS_PATH,
        level: "warn",
        detail: "Damaged header or agreement rows on lines " + damaged.join(", "),
      })
    ops.push(...takeOver(picture, ops, log === undefined))
  }
  const { rows, retired, evicted } = projectAgreements(ops, { threshold: 1 })
  const ids = [...rows, ...retired, ...evicted].filter((row) => ended(row, now)).flatMap((row) => row.ids)
  if (ids.length) checks.push({ name: "Ended agreements", level: "ok", detail: ids.join(", ") })
  return checks
}
