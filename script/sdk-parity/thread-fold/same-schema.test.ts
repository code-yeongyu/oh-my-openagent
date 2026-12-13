import { expect, test } from "bun:test"
import { sameSchema } from "./proof"

const schema = (thread: Record<string, unknown>, deadline: Record<string, unknown>) => ({
  type: "object",
  properties: {
    thread: { type: "string", ...thread },
    deadline_ms: { type: "integer", minimum: 1, ...deadline },
  },
  required: ["thread"],
})
const base = schema(
  { description: "Recipient thread: its thread value." },
  { description: "Milliseconds before the call times out." },
)

test("#given a field doc reworded #when compared #then the schema is still the expected fold", () => {
  expect(
    sameSchema(schema({ description: "The thread value, an alias or a name." }, base.properties.deadline_ms), base),
  ).toBe(true)
})

test("#given a field doc deleted or emptied #when compared #then the schema is refused", () => {
  expect(sameSchema(schema({}, base.properties.deadline_ms), base)).toBe(false)
  expect(sameSchema(schema({ description: "" }, base.properties.deadline_ms), base)).toBe(false)
  expect(sameSchema(schema({ description: "  " }, base.properties.deadline_ms), base)).toBe(false)
})

test("#given the deadline_ms doc changed, deleted or emptied #when compared #then the schema is refused", () => {
  const thread = base.properties.thread
  expect(sameSchema(schema(thread, { description: "Seconds before the call times out." }), base)).toBe(false)
  expect(sameSchema(schema(thread, {}), base)).toBe(false)
  expect(sameSchema(schema(thread, { description: "" }), base)).toBe(false)
})

test("#given a bound or a required field changed #when compared #then the schema is refused", () => {
  expect(sameSchema({ ...base, required: [] }, base)).toBe(false)
  expect(sameSchema(schema(base.properties.thread, { ...base.properties.deadline_ms, minimum: 0 }), base)).toBe(false)
})
