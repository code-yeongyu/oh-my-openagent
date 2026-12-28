import { expect, test } from "bun:test"
import { hoverLayoutShift } from "./hover-layout-shift"
import { checkSource } from "./support/check-source"

test.each([
  [".btn:hover { border: 2px solid #2563eb; }", "a.css", 1],
  [".btn { border: 2px solid transparent; } .btn:hover { border: 2px solid #2563eb; }", "a.css", 0],
  [".btn:hover { border-color: #2563eb; background: #eee; transform: translateY(-2px); }", "a.css", 0],
  [".btn:focus-visible { padding: 12px 20px; }", "a.css", 1],
  [".btn:hover { font-weight: 700; }", "a.css", 1],
  [".btn:hover { margin-left: 8px; }", "a.css", 1],
  [".btn:hover { font-size: 18px; }", "a.css", 1],
  [".btn:hover { letter-spacing: 0.05em; }", "a.css", 1],
  [".btn:hover::after { width: 100%; border-bottom: 2px solid currentColor; }", "a.css", 0],
  ['<button className="px-4 py-2 hover:border-2">Save</button>', "a.tsx", 1],
  ['<button className="border-2 border-transparent hover:border-blue-500">Save</button>', "a.tsx", 0],
  ['<button className="px-4 py-2 hover:font-bold">Tab</button>', "a.tsx", 1],
  ['<button className="px-4 py-2 focus:px-6">Expand</button>', "a.tsx", 1],
])("#given hover/focus source %s #then returns expected findings", (source, path, count) => {
  expect(checkSource(hoverLayoutShift, source, { path })).toHaveLength(count)
})
