import { describe, expect, test } from "bun:test"
import { Sql, type SqliteConnection } from "./sql"

describe("gateway Sql bind cache and row materialization", () => {
  test("preserves quoted and commented question marks across repeated and cache-evicted queries", async () => {
    const sqlite = await import("bun:sqlite")
    const db = new sqlite.Database(":memory:")
    try {
      const sql = new Sql(db as unknown as SqliteConnection)
      sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, note TEXT)")
      expect(sql.run("INSERT INTO items (id, label, note) VALUES (?, ?, ?)", [1, "a?b", null])).toBe(1)
      expect(sql.run("INSERT INTO items (id, label, note) VALUES (?, ?, ?)", [2, "c", "note-2"])).toBe(1)
      expect(sql.run("UPDATE items SET note = ? WHERE id = 999", ["unused"])).toBe(0)

      // Parameter binding ignores '?' inside quotes and comments while binding real placeholders.
      const q = "SELECT id, '?' AS lit, label, note /* ? */ FROM items -- ?\nWHERE id = ? AND label != 'no?match'"
      for (let pass = 0; pass < 3; pass++) {
        expect(sql.one(["id", "lit", "label", "note"], q, [1])).toEqual({
          id: 1,
          lit: "?",
          label: "a?b",
          note: null,
        })
      }

      // Multi-row ordered query preserves orderBy and null columns.
      expect(sql.all(["id", "label", "note"], "SELECT id, label, note FROM items", [], "id DESC")).toEqual([
        { id: 2, label: "c", note: "note-2" },
        { id: 1, label: "a?b", note: null },
      ])

      // Exceed BIND_CACHE_MAX (512) unique queries to exercise cache eviction cleanly.
      for (let i = 0; i < 600; i++) {
        const found = sql.one(["id"], `SELECT id FROM items WHERE id = ? AND ${i} = ${i}`, [2])
        expect(found).toEqual({ id: 2 })
      }
      expect(sql.one(["id", "lit", "label", "note"], q, [2])).toEqual({
        id: 2,
        lit: "?",
        label: "c",
        note: "note-2",
      })
    } finally {
      db.close()
    }
  })
})
