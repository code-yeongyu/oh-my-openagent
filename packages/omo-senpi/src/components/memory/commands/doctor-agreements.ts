import { AGREEMENTS_LOG_FILE } from "@oh-my-opencode/memory-core"
import { readAgreementFile } from "./agreement-files"
import type { DoctorCheck } from "./doctor-checks"

// The standalone doctor needs only physical line numbers, never the rule text.
const shapes = new Map<string, string[]>([
  ["add", ["t,id,text,scope"]],
  ["restore", ["t,id,text,scope"]],
  ["retire", ["t,id,by,text,scope"]],
  ["drop", ["t,id,keys,seen"]],
  ["ack", ["t,id,keys,seen"]],
  ["new", ["t,key,id,text,scope"]],
  ["again", ["t,key,id,text,scope"]],
  ["breach", ["t,key,id", "t,key,id,text"]],
  ["propose", ["t,key,id,reason"]],
  ["evict", ["t,id,keys"]],
  ["refuse", ["t,key,id,text"]],
  ["seen", ["t,id,by,text,scope,n", "t,id,by,text,scope,n,last"]],
  ["used", ["ev"]],
])

function validField([field, value]: [string, unknown]): boolean {
  switch (field) {
    case "n":
    case "seen":
      return typeof value === "number" && value >= 0 && Number.isSafeInteger(value)
    case "keys":
      return (
        Array.isArray(value) &&
        value.every(
          (key: unknown, index) => typeof key === "string" && key.length > 0 && (index === 0 || value[index - 1] < key),
        )
      )
    case "t":
      return Number.isSafeInteger(value)
    case "scope":
      return value === "global" || value === "project"
    case "by":
      return value === "human" || value === "agent"
    case "ev":
      return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
    case "last":
      return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    default:
      return typeof value === "string" && value.length > 0
  }
}

function knownLine(line: string): boolean {
  try {
    const record: unknown = JSON.parse(line)
    if (!record || typeof record !== "object" || !("op" in record) || typeof record.op !== "string") return false
    const [first, ...keys] = Object.keys(record)
    return (
      first === "op" &&
      shapes.get(record.op)?.includes(keys.join(",")) === true &&
      Object.entries(record).every(validField) &&
      JSON.stringify(record) === line
    )
  } catch {
    return false
  }
}

export async function checkAgreementLog(repoDir: string): Promise<DoctorCheck | undefined> {
  const name = AGREEMENTS_LOG_FILE
  try {
    const data = await readAgreementFile(repoDir, name)
    if (!data) return undefined
    const bad: number[] = []
    const lines = data.toString().split("\n")
    for (const [index, line] of lines.entries()) {
      if (index === lines.length - 1 ? line !== "" : !knownLine(line)) bad.push(index + 1)
    }
    if (!bad.length) return undefined
    return { name, level: "warn", detail: "Invalid or unknown operations on lines " + bad.join(", ") }
  } catch {
    return { name, level: "fail", detail: "Cannot read the agreement log as a regular file." }
  }
}
