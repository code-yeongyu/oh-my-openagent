interface TermsComponent {
  render(width: number): string[]
  handleInput(data: string): void
  invalidate(): void
  dispose(): void
}

interface HostTui {
  requestRender(): void
  getFocusedComponent?(): unknown
}

export interface TermsTiming {
  /** Milliseconds on a monotonic clock. */
  readonly now?: () => number
  /** How often to look again while another screen has the keyboard. */
  readonly focusPollMs?: number
}

export interface TermsDialog {
  readonly controller: AbortController
  readonly context: { isIdle?(): boolean }
  onSettled?: () => void
  readonly ui: {
    custom(
      factory: (
        tui: HostTui,
        theme: { fg(color: string, text: string): string },
        bindings: unknown,
        done: () => void,
      ) => TermsComponent | Promise<TermsComponent>,
    ): Promise<void>
    getEditorText?(): string
    setEditorText?(text: string): void
    pasteToEditor?(text: string): void
    notify(message: string, type: "info" | "warning"): void
  }
}

/** A move counts only after this much quiet since the first paint and since the key before it. */
const QUIET_MS = 400
/** An Enter on Accept counts only this long after the key before it. */
const CONFIRM_MS = 150

function editorInput(data: string, decodeKittyPrintable: (key: string) => string | undefined): string | undefined {
  if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) return data.slice(6, -6)
  if (data.startsWith("\x1b")) return decodeKittyPrintable(data)
  return /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+$/.test(data) ? data : undefined
}

const editorReady = (dialog: TermsDialog) => dialog.context.isIdle?.() !== false && !dialog.ui.getEditorText?.()

// Ask only while the editor is empty and no turn is running.
async function waitForEditor(dialog: TermsDialog): Promise<void> {
  const { signal } = dialog.controller
  while (!signal.aborted && !editorReady(dialog)) {
    const settled = Promise.withResolvers<undefined>()
    const resume = () => settled.resolve(undefined)
    dialog.onSettled = resume
    signal.addEventListener("abort", resume, { once: true })
    await settled.promise
    signal.removeEventListener("abort", resume)
    dialog.onSettled = undefined
  }
}

// The host replaces whatever holds the keyboard with the question. Wait until the composer holds it again,
// so an open selector is never thrown away and its keys never reach the question.
async function waitForComposer(
  dialog: TermsDialog,
  tui: HostTui,
  isComposer: (component: unknown) => boolean,
  pollMs: number,
): Promise<void> {
  const { signal } = dialog.controller
  const focused = () => typeof tui.getFocusedComponent !== "function" || isComposer(tui.getFocusedComponent())
  while (!signal.aborted && !(focused() && editorReady(dialog))) {
    const tick = Promise.withResolvers<undefined>()
    const timer = setTimeout(() => tick.resolve(undefined), pollMs)
    timer.unref?.()
    const resume = () => tick.resolve(undefined)
    signal.addEventListener("abort", resume, { once: true })
    await tick.promise
    clearTimeout(timer)
    signal.removeEventListener("abort", resume)
  }
}

export async function askTerms(dialog: TermsDialog, question: string, timing: TermsTiming = {}): Promise<boolean> {
  const {
    ui,
    controller: { signal },
  } = dialog
  const now = timing.now ?? (() => performance.now())
  const { Editor, decodeKittyPrintable, isKeyRelease, isKeyRepeat, matchesKey, wrapTextWithAnsi } =
    await import("@earendil-works/pi-tui")
  await waitForEditor(dialog)
  if (signal.aborted) return false

  let accepted = false
  let closed = false
  let cancel: (() => void) | undefined
  try {
    await ui.custom(async (tui, theme, _bindings, done) => {
      let selected = false
      let highlighted = false
      let paintedAt: number | undefined
      let lastKeyAt = Number.NEGATIVE_INFINITY
      const close = () => {
        if (closed) return
        closed = true
        done()
      }
      await waitForComposer(dialog, tui, (component) => component instanceof Editor, timing.focusPollMs ?? 100)
      if (signal.aborted) {
        // The host puts back the editor text from before the wait. Keep what the person typed since.
        const draft = ui.getEditorText?.()
        close()
        if (draft !== undefined) ui.setEditorText?.(draft)
      }
      cancel = close
      signal.addEventListener("abort", close, { once: true })
      return {
        render(width) {
          // Only a choice that was already on screen can be confirmed.
          highlighted = selected
          paintedAt ??= now()
          const border = theme.fg("dim", "─".repeat(width))
          const rows = wrapTextWithAnsi(question, Math.max(1, width - 2)).map((line) => " " + line)
          return [
            border,
            "",
            ...rows,
            "",
            selected ? "   Later" : theme.fg("accent", " → Later"),
            selected ? theme.fg("accent", " → Accept") : "   Accept",
            "",
            ...wrapTextWithAnsi(" ↑↓ or Tab to move  Enter to choose  Esc for Later", width).map((line) =>
              theme.fg("dim", line),
            ),
            "",
            border,
          ]
        },
        handleInput(data) {
          if (closed || signal.aborted || (data.startsWith("\x1b[") && isKeyRelease(data))) return
          const at = now()
          const since = Math.min(at - lastKeyAt, paintedAt === undefined ? 0 : at - paintedAt)
          lastKeyAt = at
          const move = matchesKey(data, "down") || matchesKey(data, "up") || matchesKey(data, "tab")
          const enter = data !== "\n" && matchesKey(data, "enter")
          // Input from before the question was on screen was not meant for it.
          if (paintedAt === undefined && (move || enter)) return
          if (move) {
            // A key in a quick run was meant for the screen this question replaced.
            if (isKeyRepeat(data) || since < QUIET_MS) return
            selected = matchesKey(data, "tab") ? !selected : matchesKey(data, "down")
            highlighted = false
            tui.requestRender()
            return
          }
          if (enter) {
            // No person moves and confirms this fast. The choice stays on screen, so a deliberate Enter still works.
            if (highlighted && since < CONFIRM_MS) return
            accepted = highlighted && !isKeyRepeat(data)
            close()
            return
          }
          // Every other key keeps Later. done() restores the editor first, then it gets the text back.
          close()
          const text = editorInput(data, decodeKittyPrintable)
          if (text) ui.pasteToEditor?.(text)
        },
        invalidate() {},
        dispose: close,
      }
    })
    return accepted && !signal.aborted
  } catch {
    return false
  } finally {
    closed = true
    if (cancel) signal.removeEventListener("abort", cancel)
  }
}
