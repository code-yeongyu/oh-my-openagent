import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { callToolViaDaemon, currentRequestContext } from "../src/daemon-client.js";
import { DaemonUnreachableError } from "../src/ensure-daemon.js";
import { authEnvelope } from "../src/ipc-protocol.js";
import type { DaemonPaths } from "../src/paths.js";
import { createLineDecoder, encodeJsonLine } from "../src/socket-jsonrpc.js";
import { daemonTestPaths } from "./daemon-path-fixture.js";

const tempDirectories: string[] = [];
// #15470: a client holds its lease on the daemon open for its whole life, so the fake daemons' connections are ended
// here before each one closes.
const sockets = new Set<Socket>();
const servers = {
	list: [] as ReturnType<typeof createServer>[],
	push(server: ReturnType<typeof createServer>): void {
		server.on("connection", (socket) => {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
		});
		this.list.push(server);
	},
};

afterEach(async () => {
	for (const socket of sockets) socket.destroy();
	for (const server of servers.list.splice(0)) {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempPaths(): DaemonPaths {
	const dir = mkdtempSync(join(tmpdir(), "lsp-daemon-retry-"));
	tempDirectories.push(dir);
	const paths = daemonTestPaths(dir);
	mkdirSync(paths.dir, { recursive: true });
	writeFileSync(paths.auth, "retry-test-token\n", { mode: 0o600 });
	return paths;
}

function defaultContext() {
	return currentRequestContext();
}

function jsonRpcMethod(message: unknown): string | undefined {
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const method = Reflect.get(message, "method");
	return typeof method === "string" ? method : undefined;
}

function jsonRpcId(message: unknown): string | number | null | undefined {
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const id = Reflect.get(message, "id");
	return typeof id === "string" || typeof id === "number" || id === null ? id : undefined;
}

function cancelTargetId(message: unknown): string | number | undefined {
	if (!message || typeof message !== "object" || Array.isArray(message)) return undefined;
	const params = Reflect.get(message, "params");
	if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
	const id = Reflect.get(params, "id");
	return typeof id === "string" || typeof id === "number" ? id : undefined;
}

function createMessageRecorder() {
	const messages: unknown[] = [];
	const waiters: Array<() => void> = [];
	return {
		messages,
		push(message: unknown): void {
			messages.push(message);
			for (const wake of waiters.splice(0)) wake();
		},
		waitForCount(count: number): Promise<void> {
			if (messages.length >= count) return Promise.resolve();
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					reject(new Error(`waited for ${count} daemon messages, observed ${messages.length}`));
				}, 1_000);
				const wake = (): void => {
					if (messages.length < count) {
						waiters.push(wake);
						return;
					}
					clearTimeout(timer);
					resolve();
				};
				waiters.push(wake);
			});
		},
	};
}

function recordMessages(socket: Socket, recorder: ReturnType<typeof createMessageRecorder>): void {
	const decoder = createLineDecoder((message) => recorder.push(message));
	socket.on("data", (chunk: Buffer) => decoder.push(chunk));
}

function answerProbe(socket: Socket, message: unknown, paths: DaemonPaths): boolean {
	if (jsonRpcMethod(message) === "omo/attach") {
		socket.write(encodeJsonLine({ jsonrpc: "2.0", id: jsonRpcId(message), result: { attached: true } }));
		return true;
	}
	if (jsonRpcMethod(message) !== "omo/ping") return false;
	expect(extractToken(message)).toBe(readFileSync(paths.auth, "utf8").trim());
	socket.write(
		encodeJsonLine({
			jsonrpc: "2.0",
			id: jsonRpcId(message),
			result: {
				pid: process.pid,
				nonce: "retry-test-owner",
				startedAt: "test",
				endpoint: { kind: "missing", path: paths.socket },
			},
		}),
	);
	return true;
}

describe("daemon-client retry discipline", () => {
	it("does not delay the first attempt when the daemon is reachable", async () => {
		const paths = tempPaths();
		const delays: number[] = [];
		let requestCount = 0;
		const server = createServer((socket) => {
			const decoder = createLineDecoder((message) => {
				if (answerProbe(socket, message, paths)) return;
				requestCount += 1;
				socket.write(
					encodeJsonLine({
						jsonrpc: "2.0",
						id: jsonRpcId(message),
						result: { content: [{ type: "text", text: "ready" }] },
					}),
				);
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(paths.socket, resolve));

		const result = await callToolViaDaemon(
			"status",
			{},
			{
				paths,
				context: defaultContext(),
				sleep: async (ms) => {
					delays.push(ms);
				},
			},
		);

		expect(result.isError).not.toBe(true);
		expect(result.content[0]?.text).toBe("ready");
		expect(requestCount).toBe(1);
		expect(delays).toEqual([]);
	});

	it("ensures once after failed startup and only probes on subsequent attempts", async () => {
		const paths = tempPaths();
		let ensureCount = 0;
		let probeCount = 0;
		const delays: number[] = [];
		const result = await callToolViaDaemon(
			"status",
			{},
			{
				paths,
				context: defaultContext(),
				ensure: async () => {
					ensureCount += 1;
					throw new DaemonUnreachableError(paths.socket);
				},
				probe: async () => {
					probeCount += 1;
					return false;
				},
				sleep: async (ms: number) => {
					delays.push(ms);
				},
			},
		);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("unreachable");
		expect(ensureCount).toBe(1);
		expect(probeCount).toBe(2);
		expect(delays).toEqual([100, 300]);
	});

	it("cancels during retry backoff without another ensure or probe", async () => {
		const paths = tempPaths();
		const controller = new AbortController();
		let ensureCount = 0;
		let probeCount = 0;
		const result = await callToolViaDaemon(
			"status",
			{},
			{
				paths,
				context: defaultContext(),
				signal: controller.signal,
				ensure: async () => {
					ensureCount += 1;
					throw new DaemonUnreachableError(paths.socket);
				},
				sleep: async () => {
					if (ensureCount > 0) controller.abort();
				},
				probe: async () => {
					probeCount += 1;
					return false;
				},
			},
		);
		expect(result.content[0]?.text).toContain("cancelled");
		expect(ensureCount).toBe(1);
		expect(probeCount).toBe(0);
	});

	it("#given a server that never answers in time #when the call times out #then the request is executed exactly once", async () => {
		const paths = tempPaths();
		let requestCount = 0;
		const server = createServer((socket) => {
			const decoder = createLineDecoder(() => {
				requestCount += 1;
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(paths.socket, resolve));

		const result = await callToolViaDaemon(
			"status",
			{},
			{
				paths,
				ensure: async () => {},
				requestTimeoutMs: 100,
				context: defaultContext(),
			},
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("daemon request timed out");
		expect(result.content[0]?.text).not.toContain("unreachable");
		expect(requestCount).toBe(1);
	});

	it("#given a daemon request timeout #when request bytes were written #then an authenticated cancel is sent for the proxy id before close", async () => {
		const paths = tempPaths();
		const recorder = createMessageRecorder();
		const server = createServer((socket) => {
			recordMessages(socket, recorder);
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(paths.socket, resolve));

		const result = await callToolViaDaemon(
			"status",
			{},
			{ paths, ensure: async () => {}, requestTimeoutMs: 50, context: defaultContext() },
		);
		await recorder.waitForCount(2);

		const request = recorder.messages.find((message) => jsonRpcMethod(message) === "tools/call");
		const cancel = recorder.messages.find((message) => jsonRpcMethod(message) === "$/cancelRequest");
		expect(result.isError).toBe(true);
		expect(jsonRpcId(request)).not.toBe(1);
		expect(cancelTargetId(cancel)).toBe(jsonRpcId(request));
		expect(extractToken(cancel)).toBe("retry-test-token");
	});

	it("#given a caller abort #when request bytes were written #then the daemon client sends authenticated cancellation for the same proxy id", async () => {
		const paths = tempPaths();
		const controller = new AbortController();
		const recorder = createMessageRecorder();
		const server = createServer((socket) => {
			const decoder = createLineDecoder((message) => {
				recorder.push(message);
				if (jsonRpcMethod(message) === "tools/call") controller.abort();
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(paths.socket, resolve));

		const result = await callToolViaDaemon(
			"status",
			{},
			{ paths, ensure: async () => {}, requestTimeoutMs: 100, signal: controller.signal, context: defaultContext() },
		);
		await recorder.waitForCount(2);

		const request = recorder.messages.find((message) => jsonRpcMethod(message) === "tools/call");
		const cancel = recorder.messages.find((message) => jsonRpcMethod(message) === "$/cancelRequest");
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("cancelled");
		expect(result.content[0]?.text).not.toContain("unreachable");
		expect(cancelTargetId(cancel)).toBe(jsonRpcId(request));
		expect(extractToken(cancel)).toBe("retry-test-token");
	});

	it("#given the socket appears only after the first connect failure #when retrying #then the second attempt succeeds with one delivered request", async () => {
		const paths = tempPaths();
		let requestCount = 0;
		let ensureCallCount = 0;
		let backoffCount = 0;
		let probeCount = 0;

		const server = createServer((socket) => {
			const decoder = createLineDecoder((message) => {
				if (answerProbe(socket, message, paths)) {
					probeCount += 1;
					return;
				}
				requestCount += 1;
				const id = jsonRpcId(message);
				socket.write(encodeJsonLine({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } }));
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(server);

		const ensure = async (): Promise<void> => {
			ensureCallCount += 1;
		};

		const result = await callToolViaDaemon(
			"status",
			{},
			{
				paths,
				ensure,
				sleep: async () => {
					backoffCount += 1;
					if (backoffCount === 1) await new Promise<void>((resolve) => server.listen(paths.socket, resolve));
				},
				requestTimeoutMs: 2000,
				context: defaultContext(),
			},
		);

		expect(result.content[0]?.text).toBe("ok");
		expect(requestCount).toBe(1);
		expect(ensureCallCount).toBe(1);
		expect(probeCount).toBe(1);
	});

	it("#given the server closes the connection after reading the request #when the next ensure reopens the daemon #then the second attempt succeeds", async () => {
		const paths = tempPaths();
		let ensureCallCount = 0;
		let requestCount = 0;

		const closingServer = createServer((socket) => {
			const decoder = createLineDecoder(() => {
				requestCount += 1;
				socket.destroy();
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(closingServer);

		const stableServer = createServer((socket) => {
			const decoder = createLineDecoder((message) => {
				requestCount += 1;
				const id = jsonRpcId(message);
				socket.write(encodeJsonLine({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } }));
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(stableServer);

		await new Promise<void>((resolve) => closingServer.listen(paths.socket, resolve));

		const ensure = async (): Promise<void> => {
			ensureCallCount += 1;
			if (ensureCallCount === 1) return;
			await new Promise<void>((resolve) => closingServer.close(() => resolve()));
			await new Promise<void>((resolve) => stableServer.listen(paths.socket, resolve));
		};

		const result = await callToolViaDaemon(
			"status",
			{},
			{
				paths,
				ensure,
				requestTimeoutMs: 2000,
				context: defaultContext(),
			},
		);

		expect(result.content[0]?.text).toBe("ok");
		expect(ensureCallCount).toBe(2);
		expect(requestCount).toBe(2);
	});

	it("#given every attempt closes the connection after reading the request #when all three retries close #then the call is reported as a daemon connection failure", async () => {
		const paths = tempPaths();
		let requestCount = 0;
		const server = createServer((socket) => {
			const decoder = createLineDecoder(() => {
				requestCount += 1;
				socket.destroy();
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(paths.socket, resolve));

		const result = await callToolViaDaemon(
			"status",
			{},
			{
				paths,
				ensure: async () => {},
				requestTimeoutMs: 2000,
				context: defaultContext(),
			},
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("daemon connection closed");
		expect(requestCount).toBe(3);
	});

	it("#given a mutating rename cannot connect #when no request bytes were written #then it is not retried", async () => {
		const paths = tempPaths();
		let ensureCallCount = 0;
		const result = await callToolViaDaemon(
			"rename",
			{ filePath: "a.ts", line: 1, character: 0, newName: "b" },
			{
				paths,
				ensure: async () => {
					ensureCallCount += 1;
				},
				requestTimeoutMs: 50,
				context: defaultContext(),
			},
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("daemon");
		expect(ensureCallCount).toBe(1);
	});

	it("#given a non-idempotent format tool #when the daemon closes after reading the request #then it is not retried (at-most-once)", async () => {
		const paths = tempPaths();
		let requestCount = 0;
		let ensureCallCount = 0;
		const server = createServer((socket) => {
			const decoder = createLineDecoder(() => {
				requestCount += 1;
				socket.destroy();
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(paths.socket, resolve));

		const result = await callToolViaDaemon(
			"format",
			{ filePath: "a.ts" },
			{
				paths,
				ensure: async () => {
					ensureCallCount += 1;
				},
				requestTimeoutMs: 2000,
				context: defaultContext(),
			},
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("daemon connection closed");
		expect(requestCount).toBe(1);
		expect(ensureCallCount).toBe(1);
	});

	it("#given a persisted install_decision tool #when the daemon closes after reading the request #then it is not retried", async () => {
		const paths = tempPaths();
		let requestCount = 0;
		const server = createServer((socket) => {
			const decoder = createLineDecoder(() => {
				requestCount += 1;
				socket.destroy();
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(paths.socket, resolve));

		const result = await callToolViaDaemon(
			"install_decision",
			{ server_id: "rust", decision: "allowed" },
			{ paths, ensure: async () => {}, requestTimeoutMs: 2000, context: defaultContext() },
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("daemon connection closed");
		expect(requestCount).toBe(1);
	});

	it("#given a read-only diagnostics tool #when the daemon closes after reading the request #then the retry recovers exactly once on the second ensure", async () => {
		const paths = tempPaths();
		let requestCount = 0;
		let ensureCallCount = 0;

		const closingServer = createServer((socket) => {
			const decoder = createLineDecoder(() => {
				requestCount += 1;
				socket.destroy();
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(closingServer);

		const stableServer = createServer((socket) => {
			const decoder = createLineDecoder((message) => {
				requestCount += 1;
				const id = jsonRpcId(message);
				socket.write(encodeJsonLine({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } }));
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(stableServer);

		await new Promise<void>((resolve) => closingServer.listen(paths.socket, resolve));

		const ensure = async (): Promise<void> => {
			ensureCallCount += 1;
			if (ensureCallCount === 1) return;
			await new Promise<void>((resolve) => closingServer.close(() => resolve()));
			await new Promise<void>((resolve) => stableServer.listen(paths.socket, resolve));
		};

		const result = await callToolViaDaemon(
			"diagnostics",
			{ filePath: "a.ts" },
			{
				paths,
				ensure,
				requestTimeoutMs: 2000,
				context: defaultContext(),
			},
		);

		expect(result.content[0]?.text).toBe("ok");
		expect(result.isError).toBe(false);
		expect(ensureCallCount).toBe(2);
		expect(requestCount).toBe(2);
	});

	it.each([
		{ label: "null", result: null },
		{ label: "array", result: [] },
		{ label: "non-array content", result: { content: "not-an-array" } },
	])(
		"#given an invalid daemon result $label #when the response is received #then it is rejected without retry",
		async ({ result: invalidResult }) => {
			const paths = tempPaths();
			let requestCount = 0;
			const server = createServer((socket) => {
				const decoder = createLineDecoder((message) => {
					requestCount += 1;
					socket.write(encodeJsonLine({ jsonrpc: "2.0", id: jsonRpcId(message), result: invalidResult }));
				});
				socket.on("data", (chunk) => decoder.push(chunk));
			});
			servers.push(server);
			await new Promise<void>((resolve) => server.listen(paths.socket, resolve));

			const result = await callToolViaDaemon(
				"status",
				{},
				{
					paths,
					ensure: async () => {},
					requestTimeoutMs: 2000,
					context: defaultContext(),
				},
			);

			expect(result.content[0]?.text).toContain("invalid daemon response");
			expect(requestCount).toBe(1);
		},
	);

	it("given auth is rotated before Core dispatch when the client is rejected then it rereads auth exactly once", async () => {
		const paths = tempPaths();
		const freshToken = "fresh-retry-test-token";
		let requestCount = 0;
		let probeCount = 0;
		const seenTokens: string[] = [];
		const server = createServer((socket) => {
			const decoder = createLineDecoder((message) => {
				if (answerProbe(socket, message, paths)) {
					probeCount += 1;
					return;
				}
				requestCount += 1;
				const token = extractToken(message);
				if (token) seenTokens.push(token);
				if (requestCount === 1) {
					writeFileSync(paths.auth, `${freshToken}\n`, { mode: 0o600 });
					socket.write(
						encodeJsonLine({
							jsonrpc: "2.0",
							id: jsonRpcId(message),
							error: {
								code: -32001,
								message: "daemon authentication failed",
								data: { code: "daemon_authentication_failed" },
							},
						}),
					);
					return;
				}
				socket.write(
					encodeJsonLine({
						jsonrpc: "2.0",
						id: jsonRpcId(message),
						result: { content: [{ type: "text", text: "ok" }] },
					}),
				);
			});
			socket.on("data", (chunk) => decoder.push(chunk));
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(paths.socket, resolve));

		const result = await callToolViaDaemon(
			"status",
			{},
			{ paths, ensure: async () => {}, requestTimeoutMs: 2000, context: defaultContext() },
		);

		expect(result.content[0]?.text).toBe("ok");
		expect(requestCount).toBe(2);
		expect(probeCount).toBe(1);
		expect(seenTokens).toEqual(["retry-test-token", freshToken]);
		expect(readFileSync(paths.auth, "utf8").trim()).toBe(freshToken);
	});
});

function extractToken(message: unknown): string | null {
	if (!message || typeof message !== "object" || Array.isArray(message)) return null;
	const params = Reflect.get(message, "params");
	if (!params || typeof params !== "object" || Array.isArray(params)) return null;
	const omo = Reflect.get(params, "_omo");
	if (!omo || typeof omo !== "object" || Array.isArray(omo)) return null;
	const expected = authEnvelope("probe");
	const token = Reflect.get(omo, "token");
	return Reflect.get(omo, "protocolVersion") === expected.protocolVersion && typeof token === "string" ? token : null;
}
