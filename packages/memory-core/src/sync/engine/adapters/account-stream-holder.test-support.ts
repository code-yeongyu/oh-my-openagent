import { createHttpTransport } from "./http-transport"

const [baseUrl, pinDir] = process.argv.slice(2)
createHttpTransport({
  baseUrl,
  token: () => "fixture",
  streamScope: { pinDir, account: "account", device: "device" },
}).subscribe({
  onConnected: () => undefined,
  onAdvanced: () => undefined,
  onStateChanged: () => undefined,
})
