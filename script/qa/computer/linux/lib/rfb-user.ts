// The person at the machine: an RFB client of the session's own Xvnc. Its keys and buttons enter
// the server through the VNC keyboard and pointer, which are devices like any other and not
// XTEST, so the engine must treat them as the user's.
import type { Socket } from "bun"

const VERSION = new TextEncoder().encode("RFB 003.008\n")
const NO_AUTHENTICATION = 1
const KEY_EVENT = 4
const POINTER_EVENT = 5

export const KEYSYM = { control: 0xffe3, alt: 0xffe9, shift: 0xffe1, escape: 0xff1b } as const

export function keyEvent(keysym: number, down: boolean): Uint8Array {
  const message = new Uint8Array(8)
  message[0] = KEY_EVENT
  message[1] = down ? 1 : 0
  new DataView(message.buffer).setUint32(4, keysym)
  return message
}

export function pointerEvent(x: number, y: number, buttons: number): Uint8Array {
  const message = new Uint8Array(6)
  message[0] = POINTER_EVENT
  message[1] = buttons
  const view = new DataView(message.buffer)
  view.setUint16(2, x)
  view.setUint16(4, y)
  return message
}

class Reader {
  private buffered = new Uint8Array(0)
  private waiting: { count: number; resolve(bytes: Uint8Array): void; reject(error: Error): void } | undefined
  private ended: Error | undefined

  push(chunk: Uint8Array): void {
    const joined = new Uint8Array(this.buffered.length + chunk.length)
    joined.set(this.buffered)
    joined.set(chunk, this.buffered.length)
    this.buffered = joined
    this.settle()
  }

  end(error: Error): void {
    this.ended = error
    this.settle()
  }

  take(count: number): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      this.waiting = { count, resolve, reject }
      this.settle()
    })
  }

  private settle(): void {
    const { waiting } = this
    if (waiting === undefined) return
    if (this.buffered.length >= waiting.count) {
      this.waiting = undefined
      const taken = this.buffered.slice(0, waiting.count)
      this.buffered = this.buffered.slice(waiting.count)
      waiting.resolve(taken)
    } else if (this.ended !== undefined) {
      this.waiting = undefined
      waiting.reject(this.ended)
    }
  }
}

export class RfbUser {
  private constructor(private readonly socket: Socket) {}

  static async connect(path: string): Promise<RfbUser> {
    const reader = new Reader()
    const socket = await Bun.connect({
      unix: path,
      socket: {
        data: (_socket, chunk) => reader.push(chunk),
        close: () => reader.end(new Error("the VNC server closed the connection")),
        error: (_socket, error) => reader.end(error),
      },
    })
    await reader.take(VERSION.length)
    socket.write(VERSION)
    const [types = 0] = await reader.take(1)
    if (!(await reader.take(types)).includes(NO_AUTHENTICATION)) throw new Error("the VNC server asks for a password")
    socket.write(new Uint8Array([NO_AUTHENTICATION]))
    const result = new DataView((await reader.take(4)).buffer).getUint32(0)
    if (result !== 0) throw new Error(`the VNC server refused the connection: ${result}`)
    socket.write(new Uint8Array([1]))
    // ServerInit: size, pixel format, name length. Nothing after it is needed.
    await reader.take(24)
    return new RfbUser(socket)
  }

  /** Types printable ASCII, one key at a time. */
  type(text: string): void {
    for (const character of text) this.press(character.charCodeAt(0))
  }

  press(keysym: number): void {
    this.socket.write(keyEvent(keysym, true))
    this.socket.write(keyEvent(keysym, false))
  }

  /** Holds every key but the last, presses the last, and lets go. */
  chord(keysyms: readonly number[]): void {
    for (const keysym of keysyms) this.socket.write(keyEvent(keysym, true))
    for (const keysym of [...keysyms].reverse()) this.socket.write(keyEvent(keysym, false))
  }

  click(x: number, y: number): void {
    for (const buttons of [0, 1, 0]) this.socket.write(pointerEvent(x, y, buttons))
  }

  close(): void {
    this.socket.end()
  }
}
