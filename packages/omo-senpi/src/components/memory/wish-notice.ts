import { writeRunTextAtomic } from "./worker/run-artifacts"
import { createHash } from "node:crypto"
import { dirname, join } from "node:path"
import { mkdir, readFile, readdir, rm, existsSync } from "@oh-my-opencode/memory-core/fs"
import { createLockRecord, withLock, plainText, type AgreementProposal } from "@oh-my-opencode/memory-core"

function key(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}
type Surface = { window?: object; sender?: string; show: (line: string) => boolean }
const open = new Map<string, Map<object | undefined, Surface>>()
const make = (dir: string) => mkdir(dir, { recursive: true, mode: 0o700 })
function sessionPath(dir: string, session: string) {
  return join(dir, "wish-sessions", key(session))
}

export function wishMarker(proposal: AgreementProposal, id: string, words: string) {
  const { sessionId, messageId } = proposal.candidate.source
  const said = proposal.evidence(sessionId, messageId)
  if (said?.origin !== "person" || !said.sentAt || !said.text) return
  const prose = said.text.replace(
    /"[^"]*"|“[^”]*”|‘[^’]*’|(?<!\p{L})'[^']*'(?!\p{L})|「[^」]*」|\x60[^\x60]*\x60/gu,
    "",
  )
  const language =
    (prose.match(/\p{Script=Hangul}/gu)?.length ?? 0) > (prose.match(/\p{Script=Latin}/gu)?.length ?? 0) ? "ko" : "en"
  const date = said.sentAt.slice(0, 10)
  return {
    words: excerpt(words),
    sessionId,
    sender: said.sender?.id,
    name: [key(sessionId), key(messageId, said.sentAt), id, language, date].join("."),
  }
}

export async function queueWish(dir: string, item: NonNullable<ReturnType<typeof wishMarker>>) {
  const { sessionId, sender, name } = item
  const folder = join(dir, "wishes", key(sender))
  if (name.includes(".learning.") && existsSync(join(folder, "learning-shown"))) return
  const path = join(folder, name)
  await make(folder)
  await make(path)
  if (!existsSync(path + ".rule")) await writeRunTextAtomic(path + ".rule", item.words)
  const live = open.get(sessionPath(dir, sessionId))
  for (const surface of live?.values() ?? []) if (surface.sender === sender) await show(path, name, surface, false)
}

function excerpt(words: string) {
  const chars = Array.from(plainText(words).replace(/\s+/gu, " ").trim())
  return chars.length > 96 ? chars.slice(0, 95).join("") + "…" : chars.join("")
}

async function show(path: string, name: string, surface: Surface, dated: boolean) {
  const [, , kind, language, date] = name.split(".")
  const claim = kind === "learning" ? join(dirname(path), "learning-shown") : join(path, "shown")
  if (existsSync(claim)) return
  const file = path + ".rule"
  if (!existsSync(file)) return
  const words = excerpt(await readFile(file, "utf8"))
  const title = words ? " “" + words + "”" : ""
  const line =
    kind === "learning"
      ? learningNotice(language === "ko")
      : (dated ? date + " " : "") +
        (language === "ko"
          ? `${title.trim()} 규칙은 아직 변경되지 않았어요. /agreements에서 변경해 주세요.`
          : `The rule${title} has not changed yet. Use /agreements to change it.`)
  await withLock(
    claim + ".lock",
    await createLockRecord("wish-display"),
    async () => {
      if (existsSync(claim)) return
      // A crash between display and marking may repeat the line. Twice is better than never.
      if (!surface.show(line)) return
      await make(claim)
    },
    { waitTimeoutMs: 2000 },
  )
}

export async function attendWishes(dir: string, session: string, surface: Surface) {
  const current = sessionPath(dir, session)
  const windows = open.get(current) ?? new Map<object | undefined, Surface>()
  windows.set(surface.window, surface)
  open.set(current, windows)
  await rm(join(current, "closed"), { recursive: true, force: true })
  const folder = join(dir, "wishes", key(surface.sender))
  const names = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []
    throw error
  })
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.[a-f0-9]{64}\.(?:[a-f0-9]{10}|learning)\.(en|ko)\.\d{4}-\d{2}-\d{2}$/.test(name)) continue
    const original = join(dir, "wish-sessions", name.slice(0, 64))
    if (original !== current && !existsSync(join(original, "closed"))) continue
    if (windows.get(surface.window) !== surface) return
    await show(join(folder, name), name, surface, original !== current)
  }
}
export async function leaveWishes(dir: string, session: string, window?: object) {
  const current = sessionPath(dir, session)
  const windows = open.get(current)
  windows?.delete(window)
  if (windows?.size) return
  open.delete(current)
  await make(join(current, "closed"))
}

export function learningNotice(korean: boolean) {
  return korean
    ? "이 모델은 새 규칙을 배우지 않아요. /agreements add로 직접 추가해 주세요."
    : "This model doesn’t learn new rules. Use /agreements add to add one by hand."
}
