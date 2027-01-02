import type { ComputerEngineHost } from "../src/index.ts"

/** The first bytes of an executable of `host`: a thin 64-bit Mach-O or ELF file header, and nothing after it. */
export function executableHeader(host: ComputerEngineHost): Buffer {
  const header = Buffer.alloc(64)
  switch (host) {
    case "darwin-arm64":
      header.writeUInt32LE(0xfeedfacf, 0)
      header.writeUInt32LE(0x0100000c, 4)
      return header
    case "darwin-x64":
      header.writeUInt32LE(0xfeedfacf, 0)
      header.writeUInt32LE(0x01000007, 4)
      return header
    case "linux-arm64":
      header.write("\x7fELF\x02\x01", 0, "latin1")
      header.writeUInt16LE(183, 18)
      return header
    case "linux-x64":
      header.write("\x7fELF\x02\x01", 0, "latin1")
      header.writeUInt16LE(62, 18)
      return header
  }
}
