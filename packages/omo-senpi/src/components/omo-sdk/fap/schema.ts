import { record } from "./host"

const types = ["object", "array", "string", "boolean", "number", "integer", "null"]
const primitive = (value: unknown) =>
  value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)

// Admission, not a second output validator. Offer the common subset enforced by the host's prompted and
// native structured-output paths; refuse unknown assertions instead of sending a schema that might ignore them.
export function supportedSchema(value: unknown, depth = 0): boolean {
  if (
    depth > 12 ||
    !record(value) ||
    (Object.getPrototypeOf(value) !== null && Object.getPrototypeOf(value) !== Object.prototype)
  )
    return false
  return Object.entries(value).every(([key, field]) => {
    switch (key) {
      case "type":
        return typeof field === "string" && types.includes(field)
      case "properties":
        return (
          record(field) &&
          (Object.getPrototypeOf(field) === null || Object.getPrototypeOf(field) === Object.prototype) &&
          Object.values(field).every((child) => supportedSchema(child, depth + 1))
        )
      case "items":
        return supportedSchema(field, depth + 1)
      case "required":
        return Array.isArray(field) && field.every((name) => typeof name === "string")
      case "additionalProperties":
        return typeof field === "boolean"
      case "enum":
        return Array.isArray(field) && field.length > 0 && field.every(primitive)
      case "const":
        return primitive(field)
      case "description":
      case "title":
        return typeof field === "string"
      default:
        return false
    }
  })
}
