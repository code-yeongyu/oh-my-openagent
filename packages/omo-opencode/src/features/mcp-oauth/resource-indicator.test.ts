import { describe, expect, it } from "bun:test"
import { addResourceToParams, getResourceIndicator } from "./resource-indicator"

describe("getResourceIndicator", () => {
  it("normalizes resource URLs by stripping trailing slashes, query, and fragment while preserving path and port", () => {
    const cases: readonly (readonly [input: string, expected: string])[] = [
      ["https://mcp.example.com", "https://mcp.example.com"],
      ["https://mcp.example.com/", "https://mcp.example.com"],
      ["https://mcp.example.com/v1?token=abc&debug=true", "https://mcp.example.com/v1"],
      ["https://mcp.example.com/v1#section", "https://mcp.example.com/v1"],
      ["https://mcp.example.com/api/?key=val", "https://mcp.example.com/api"],
      ["https://mcp.example.com/org/project/v2", "https://mcp.example.com/org/project/v2"],
      ["https://mcp.example.com:8443/api/", "https://mcp.example.com:8443/api"],
    ]

    for (const [input, expected] of cases) {
      expect(getResourceIndicator(input)).toBe(expected)
    }
  })
})

describe("addResourceToParams", () => {
  it("sets, appends, and overwrites the resource parameter cleanly", () => {
    const empty = new URLSearchParams()
    addResourceToParams(empty, "https://mcp.example.com")
    expect(empty.get("resource")).toBe("https://mcp.example.com")

    const withOther = new URLSearchParams({ grant_type: "authorization_code" })
    addResourceToParams(withOther, "https://mcp.example.com/v1")
    expect(withOther.get("grant_type")).toBe("authorization_code")
    expect(withOther.get("resource")).toBe("https://mcp.example.com/v1")

    const withExisting = new URLSearchParams({ resource: "https://old.example.com" })
    addResourceToParams(withExisting, "https://new.example.com")
    expect(withExisting.get("resource")).toBe("https://new.example.com")
    expect(withExisting.getAll("resource")).toHaveLength(1)
  })
})
