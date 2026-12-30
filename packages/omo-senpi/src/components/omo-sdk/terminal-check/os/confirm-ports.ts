import type { PhraseTerminal } from "../../../../../../omo-native/sync-phrase-tty.ts"
import type { ConfirmPorts } from "../ports"

// Steps 4 and 5 of the terminal check (security design 5.2) on the controlling terminal itself, opened directly by the
// shared reader (omo-native sync-phrase-tty.ts): never stdin, stdout or a log. The code comes from the OS's secure
// random source with rejection sampling, so no digit is likelier than another.

function digits(count: number): string {
  let out = ""
  const byte = new Uint8Array(1)
  while (out.length < count) {
    crypto.getRandomValues(byte)
    // 250 is the largest multiple of 10 below 256: bytes at or above it would bias the low digits.
    if ((byte[0] ?? 255) < 250) out += String((byte[0] ?? 0) % 10)
  }
  return out
}

function after(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return
    const timer = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true })
  })
}

export function realConfirmPorts(terminal: PhraseTerminal): ConfirmPorts {
  return {
    io: {
      flushInput: async () => terminal.discardTyped(),
      write: (text) => terminal.write(text),
      readSecretLine: (signal) =>
        signal.aborted
          ? Promise.resolve(null)
          : new Promise((resolve) => {
              signal.addEventListener("abort", () => resolve(null), { once: true })
              terminal.readLine(true).then(resolve, () => resolve(null))
            }),
    },
    clock: { after },
    random: { digits },
  }
}
