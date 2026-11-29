import { connect } from "node:net";
import { isPlainRecord } from "@oh-my-opencode/mcp-stdio-core/record";

import { DaemonAuthenticationRejectedError, DaemonRequestError } from "./daemon-request-error.js";
import { authEnvelope, isAuthErrorResponse } from "./ipc-protocol.js";
import type { DaemonPaths } from "./paths.js";
import { createLineDecoder, encodeJsonLine } from "./socket-jsonrpc.js";

// #15470: every process that uses the shared daemon holds one connection to it for as long as it lives. The daemon
// ends when the last of those connections closes, which the operating system does when the process exits, however
// it exits. The connection is unref'd once attached, so it never keeps its own process alive.

const LEASE_ATTACH_TIMEOUT_MS = 2_000;
export const LEASE_METHOD = "omo/attach";

const leases = new Map<string, Promise<void>>();

export function holdDaemonLease(paths: DaemonPaths, token: string): Promise<void> {
	const held = leases.get(paths.socket);
	if (held) return held;
	const release = (): void => {
		if (leases.get(paths.socket) === attaching) leases.delete(paths.socket);
	};
	const attaching = attachLease(paths, token, release);
	leases.set(paths.socket, attaching);
	attaching.catch(release);
	return attaching;
}

function attachLease(paths: DaemonPaths, token: string, onClosed: () => void): Promise<void> {
	return new Promise((resolve, reject) => {
		const socket = connect(paths.socket);
		let attached = false;
		const fail = (error: Error): void => {
			clearTimeout(timer);
			socket.destroy();
			reject(error);
		};
		const timer = setTimeout(
			() => fail(new DaemonRequestError("daemon lease attach timed out", false)),
			LEASE_ATTACH_TIMEOUT_MS,
		);
		timer.unref();
		const decoder = createLineDecoder((message) => {
			if (attached) return;
			if (isAuthErrorResponse(message)) {
				fail(new DaemonAuthenticationRejectedError());
				return;
			}
			const result = isPlainRecord(message) ? message["result"] : undefined;
			if (!isPlainRecord(result) || result["attached"] !== true) {
				fail(new DaemonRequestError("daemon refused the lease", false));
				return;
			}
			attached = true;
			clearTimeout(timer);
			socket.unref();
			resolve();
		});
		socket.once("connect", () => {
			socket.write(
				encodeJsonLine({ jsonrpc: "2.0", id: 1, method: LEASE_METHOD, params: { _omo: authEnvelope(token) } }),
			);
		});
		socket.on("data", (chunk) => decoder.push(chunk));
		socket.on("error", (error) => {
			if (!attached) fail(new DaemonRequestError(error.message, false));
		});
		socket.once("close", () => {
			if (attached) onClosed();
			else fail(new DaemonRequestError("daemon closed the lease before attaching", false));
		});
	});
}
