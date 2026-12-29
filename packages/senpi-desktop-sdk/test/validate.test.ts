import { describe, expect, it } from "vitest"
import { parseAxNode, parseAxSnapshot } from "../src/validate"

describe("parseAxSnapshot", () => {
  const validBase = {
    text: "button Run [ref=e1]",
    nodeCount: 1,
    truncated: false,
  }

  describe("complete field - partial snapshots", () => {
    it("#given a snapshot with complete: false #when parsing #then returns valid AxSnapshot with complete false", () => {
      const input = {
        ...validBase,
        complete: false,
      }

      const result = parseAxSnapshot(input)

      expect(result).toBeDefined()
      expect(result?.complete).toBe(false)
    })

    it("#given a snapshot with complete: true #when parsing #then returns valid AxSnapshot with complete true", () => {
      const input = {
        ...validBase,
        complete: true,
      }

      const result = parseAxSnapshot(input)

      expect(result).toBeDefined()
      expect(result?.complete).toBe(true)
    })

    it("#given a snapshot without complete field #when parsing #then returns AxSnapshot with complete null", () => {
      const result = parseAxSnapshot(validBase)

      expect(result).toBeDefined()
      expect(result?.complete).toBe(null)
    })
  })

  describe("cuts field - partial snapshots", () => {
    it("#given a snapshot with cuts #when parsing #then returns AxSnapshot with cuts array", () => {
      const input = {
        ...validBase,
        cuts: [{ ref: "e1", childCount: 2 }],
      }

      const result = parseAxSnapshot(input)

      expect(result).toBeDefined()
      expect(result?.cuts).toEqual([{ ref: "e1", childCount: 2 }])
    })

    it("#given a snapshot with cuts: null #when parsing #then returns AxSnapshot with cuts empty array", () => {
      const input = {
        ...validBase,
        cuts: null,
      }

      const result = parseAxSnapshot(input)

      // null is treated as absent, so cuts becomes []
      expect(result).toBeDefined()
      expect(result?.cuts).toEqual([])
    })

    it("#given a snapshot with cuts as non-array #when parsing #then returns undefined", () => {
      const input = {
        ...validBase,
        cuts: "invalid",
      }

      const result = parseAxSnapshot(input)

      expect(result).toBeUndefined()
    })
  })

  describe("nodesObserved field - partial snapshots", () => {
    it("#given a snapshot with nodesObserved: 100 #when parsing #then returns valid AxSnapshot with nodesObserved 100", () => {
      const input = {
        ...validBase,
        nodesObserved: 100,
      }

      const result = parseAxSnapshot(input)

      expect(result).toBeDefined()
      expect(result?.nodesObserved).toBe(100)
    })

    it("#given a snapshot without nodesObserved #when parsing #then returns AxSnapshot with nodesObserved null", () => {
      const result = parseAxSnapshot(validBase)

      expect(result).toBeDefined()
      expect(result?.nodesObserved).toBe(null)
    })
  })

  describe("malformed payloads", () => {
    it("#given a snapshot with complete: 'false' (string) #when parsing #then returns undefined", () => {
      const input = {
        ...validBase,
        complete: "false",
      }

      const result = parseAxSnapshot(input)

      expect(result).toBeUndefined()
    })

    it("#given a snapshot with incomplete required fields #when parsing #then returns undefined", () => {
      const result = parseAxSnapshot({
        text: "button Run [ref=e1]",
        // missing nodeCount
        truncated: false,
      })

      expect(result).toBeUndefined()
    })

    it("#given a snapshot with non-boolean truncated #when parsing #then returns undefined", () => {
      const input = {
        text: "button Run [ref=e1]",
        nodeCount: 1,
        truncated: "false",
      }

      const result = parseAxSnapshot(input)

      expect(result).toBeUndefined()
    })
  })

  describe("partial snapshot with complete: false and cuts", () => {
    it("#given a partial snapshot with complete: false and cuts array #when parsing #then returns valid snapshot", () => {
      const input = {
        text: "button Run [ref=e1]",
        nodeCount: 1,
        truncated: false,
        complete: false,
        cuts: [{ ref: "e1", childCount: 5 }],
      }

      const result = parseAxSnapshot(input)

      expect(result).toBeDefined()
      expect(result?.complete).toBe(false)
      expect(result?.cuts).toEqual([{ ref: "e1", childCount: 5 }])
    })
  })

  describe("false in a node", () => {
    const node = {
      ref: "e1",
      role: "button",
      nativeRole: "AXButton",
      enabled: true,
      focused: false,
      childCount: 0,
    }

    it.each(["secure", "subtreeTruncated"] as const)(
      "#given %s: false #when parsing #then the node is valid",
      (field) => {
        expect(parseAxNode({ ...node, [field]: false })?.[field]).toBe(false)
      },
    )

    it.each(["secure", "subtreeTruncated"] as const)(
      "#given %s that is no boolean #when parsing #then the node is malformed",
      (field) => {
        expect(parseAxNode({ ...node, [field]: "no" })).toBeUndefined()
      },
    )
  })
})
