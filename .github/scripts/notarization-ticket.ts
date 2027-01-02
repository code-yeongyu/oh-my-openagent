// Usage: bun notarization-ticket.ts <cdhash>. Exit 0 only when Apple serves a signed notarization ticket for exactly this file.
import { ticketLookup } from "../workflows/operator-darwin-services.ts"

const cdhash = process.argv[2] ?? ""
if (!/^[0-9a-f]{40}$/.test(cdhash)) throw new Error("Expected a 40-digit cdhash")
const found = await ticketLookup()(cdhash)
console.log(`Apple's ticket service: ${found ? "signed ticket" : "no ticket"} for ${cdhash}`)
process.exit(found ? 0 : 1)
