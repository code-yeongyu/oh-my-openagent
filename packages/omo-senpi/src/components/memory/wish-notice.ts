import { writeRunTextAtomic } from "./worker/run-artifacts"
import { createHash } from "node:crypto"
import { dirname, join } from "node:path"
import { mkdir, writeFile, readFile, readdir, rm, existsSync } from "@oh-my-opencode/memory-core/fs"
import {
  getPidLiveness,
  getProcessStartIdentity,
  startIdentitiesProveReuse,
  createLockRecord,
  withLock,
  plainText,
  markNoticeShown,
  type AgreementProposal,
} from "@oh-my-opencode/memory-core"

function key(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}
type Surface = { window?: object; sender?: string; show: (line: string) => boolean }
type Attendance = { surface: Surface; file: Promise<string> }
const open = new Map<string, Map<object | undefined, Attendance>>()
const make = (dir: string) => mkdir(dir, { recursive: true, mode: 0o700 })
function sessionPath(dir: string, session: string) {
  return join(dir, "wish-sessions", key(session))
}

export function wishMarker(proposal: AgreementProposal, id: string, words: string) {
  const { sessionId, messageId } = proposal.candidate.source
  const said = proposal.evidence(sessionId, messageId)
  if (said?.origin !== "person" || !said.sentAt || !said.text) return
  const language = wishLanguage(said.text)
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
  for (const { surface } of live?.values() ?? []) if (surface.sender === sender) await show(path, name, surface, false)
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
      await markNoticeShown(claim)
    },
    { waitTimeoutMs: 2000 },
  )
}

async function register(current: string, sender?: string) {
  const owner = await createLockRecord("wish-window")
  // A single exclusive create publishes the identity even if the window dies during registration.
  const start = Buffer.from(owner.process_start).toString("base64url")
  const file = join(current, [key(sender), owner.pid, start, owner.nonce].join("."))
  await make(current)
  await writeFile(file, "", { flag: "wx", mode: 0o600 })
  return file
}

async function entries(dir: string) {
  return readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []
    throw error
  })
}

const pendingRemoval = new Set<string>()
async function removeWindow(file: string, retry = false) {
  try {
    await rm(file, { force: true })
    pendingRemoval.delete(file)
  } catch (error) {
    pendingRemoval.add(file)
    if (!retry) throw error
  }
}

async function attended(dir: string, sender?: string) {
  let live = false
  for (const name of await entries(dir)) {
    const match = /^([a-f0-9]{64})\.(\d+)\.([\w-]+)\.[a-f0-9-]{36}$/.exec(name)
    if (!match?.[3]) continue
    const pid = Number(match[2])
    if (pid === process.pid) {
      const files = await Promise.all(Array.from(open.get(dir)?.values() ?? [], (entry) => entry.file))
      if (!files.includes(join(dir, name))) {
        await removeWindow(join(dir, name), true)
      } else if (match[1] === key(sender)) live = true
      continue
    }
    const recorded = Buffer.from(match[3], "base64url").toString()
    const state = getPidLiveness(pid)
    const actual = state === "alive" ? await getProcessStartIdentity(pid) : null
    if (state === "dead" || (actual && startIdentitiesProveReuse(recorded, actual))) {
      await rm(join(dir, name), { force: true })
    } else if (match[1] === key(sender)) live = true
  }
  return live
}

export async function attendWishes(dir: string, session: string, surface: Surface) {
  for (const file of pendingRemoval) await removeWindow(file, true)
  const current = sessionPath(dir, session)
  const windows = open.get(current) ?? new Map<object | undefined, Attendance>()
  const prior = windows.get(surface.window)
  const reuse = prior && prior.surface.sender === surface.sender
  const file = reuse ? prior.file : register(current, surface.sender)
  const entry = { surface, file }
  windows.set(surface.window, entry)
  open.set(current, windows)
  try {
    await file
  } catch (error) {
    if (windows.get(surface.window) === entry) windows.delete(surface.window)
    throw error
  }
  if (prior && !reuse) await removeWindow(await prior.file)
  if (!reuse) await attended(current, surface.sender)
  const folder = join(dir, "wishes", key(surface.sender))
  const names = await entries(folder)
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.[a-f0-9]{64}\.(?:[a-f0-9]{10}|learning)\.(en|ko)\.\d{4}-\d{2}-\d{2}$/.test(name)) continue
    const original = join(dir, "wish-sessions", name.slice(0, 64))
    if (existsSync(join(folder, name, "shown"))) continue
    if (original !== current && (await attended(original, surface.sender))) continue
    if (windows.get(surface.window) !== entry) return
    await show(join(folder, name), name, surface, original !== current)
  }
}
export async function leaveWishes(dir: string, session: string, window?: object) {
  const current = sessionPath(dir, session)
  const windows = open.get(current)
  const entry = windows?.get(window)
  windows?.delete(window)
  if (!windows?.size) open.delete(current)
  if (entry) await removeWindow(await entry.file)
}

export function learningNotice(korean: boolean) {
  return korean
    ? "이 모델은 새 규칙을 배우지 않아요. /agreements add로 직접 추가해 주세요."
    : "This model doesn’t learn new rules. Use /agreements add to add one by hand."
}

export function wishLanguage(text: string) {
  const prose = text.replace(/"[^"]*"|“[^”]*”|‘[^’]*’|(?<!\p{L})'[^']*'(?!\p{L})|「[^」]*」|\x60[^\x60]*\x60/gu, " ")
  const tokens = prose.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  const korean = (word: string) => /\p{Script=Hangul}/u.test(word)
  const hangul = tokens.filter(korean).length
  const latin = tokens.filter((word) => /^\p{Script=Latin}+$/u.test(word)).length
  return (hangul >= 2 && korean(tokens.at(-1) ?? "")) || (hangul > 0 && hangul >= latin) ? "ko" : "en"
}
