import { copyFileSync } from "node:fs"
import { join } from "node:path"

import type { openBoundSession } from "./builtin-child"

type Session = Awaited<ReturnType<typeof openBoundSession>>

export async function runOpeningCell(session: Session, failedProbeDir?: string) {
  const path = process.env.PATH
  try {
    if (failedProbeDir !== undefined) {
      // Only the version probe sees this candidate. Its --version exits without a Python version.
      copyFileSync(process.execPath, join(failedProbeDir, process.platform === "win32" ? "python.exe" : "python3"))
      process.env.PATH = failedProbeDir
    }
    return await session.executeTool<{ isError?: boolean }>("eval", {
      language: "py",
      code: "1",
      summary: "open the codemode bridge",
    })
  } finally {
    if (failedProbeDir !== undefined) process.env.PATH = path
  }
}

// Model a Windows TerminateProcess exit without relying on signal delivery or interpreter cleanup.
export async function exitKernel(session: Session): Promise<void> {
  const exit = await session.executeTool("eval", {
    language: "py",
    code: "import os; os._exit(1)",
    summary: "terminate only the child interpreter",
  })
  if (!exit.content.some((part) => part.type === "text" && part.text.includes("Python kernel died"))) {
    throw new Error(`expected Python kernel exit, received ${JSON.stringify(exit.content)}`)
  }
}
