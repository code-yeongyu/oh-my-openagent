import { describe, expect, it } from "vitest";

import { resolveUsername } from "../src/paths.js";

describe("resolveUsername", () => {
	it("#given a runtime that reports the account name #when resolving #then keeps it", () => {
		expect(resolveUsername(() => "dev", { USERNAME: "other" })).toBe("dev");
	});

	it("#given Bun on Windows reporting unknown #when resolving #then uses USERNAME like Node does", () => {
		expect(resolveUsername(() => "unknown", { USERNAME: "dev" })).toBe("dev");
	});

	it("#given unknown and no USERNAME #when resolving #then uses the USERPROFILE folder name", () => {
		expect(resolveUsername(() => "unknown", { USERPROFILE: "C:\\Users\\dev" })).toBe("dev");
	});

	it("#given unknown and no account variables #when resolving #then keeps unknown", () => {
		expect(resolveUsername(() => "unknown", {})).toBe("unknown");
	});
});
