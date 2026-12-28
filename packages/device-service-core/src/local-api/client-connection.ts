// Vendored from sisyphuslabs/omo-relay-daemon@dbc3ff7841c93b901476842f242d4bc9fb711604 packages/local-api/src/client-connection.ts
import { LocalApiError } from "./errors.ts";
import { encodeLine, LineDecoder, parseLine } from "./framing.ts";
import { lineBytes, LOCAL_INLINE_MAX } from "./limits.ts";
import type { LocalEvent, LocalRequest, RequestType, ResponseData } from "./protocol.ts";
import type { Transport } from "./transport.ts";
import { validateEvent, validateResponse } from "./validate.ts";

type ParamsOf<R> = R extends unknown ? Omit<R, "id" | "type"> : never;
export type RequestParams<T extends RequestType> = ParamsOf<
  Extract<LocalRequest, { readonly type: T }>
>;

type Pending = {
  readonly settle: (message: unknown) => void;
  readonly fail: (error: LocalApiError) => void;
};

// Arms `expire` to run after `ms` and returns its cancel; tests inject one to fire an expiry without waiting.
export type DeadlineTimer = (expire: () => void, ms: number) => () => void;
// `expiredHoldMs` (#1116): how long a timed-out request's id still takes a late answer quietly. Unset, it does for the
// life of the connection (the default); set, the id is forgotten after that long and a later answer is a stray line.
export type RequestDeadline = {
  readonly timer: DeadlineTimer;
  readonly ms: number;
  readonly expiredHoldMs?: number;
};
// #1643: a request leaves the pending map when it settles, answered or timed out; nothing of it is kept afterwards.
// Ids are minted in order and never reused, so an answer to an id this connection sent that is no longer pending is a
// late answer to a timed-out request and is dropped; an answer to an id it never sent is a protocol violation.
const MINTED_ID = /^[1-9][0-9]*$/;

const typeOf = (message: unknown): unknown =>
  typeof message === "object" && message !== null ? Reflect.get(message, "type") : undefined;

// One connection from its hello on: the first message is the handshake answer; afterwards requests are correlated
// by id and events are validated and handed on. A message the contract does not allow is a protocol violation: it
// fails every pending request and closes the connection.
export class ClientConnection {
  readonly #transport: Transport;
  readonly #onEvent: (event: LocalEvent) => void;
  readonly #pending = new Map<string, Pending>();
  readonly #expired = new Set<string>();
  readonly closed: Promise<void>;
  readonly #first: Promise<unknown>;
  #resolveFirst: ((message: unknown) => void) | undefined;
  #rejectFirst: ((error: LocalApiError) => void) | undefined;
  #nextId = 1;
  #ended = false;
  #oversized = 0;

  readonly #deadline: RequestDeadline;

  constructor(
    transport: Transport,
    onEvent: (event: LocalEvent) => void,
    deadline: RequestDeadline,
  ) {
    this.#transport = transport;
    this.#onEvent = onEvent;
    this.#deadline = deadline;
    this.#first = new Promise<unknown>((resolve, reject) => {
      this.#resolveFirst = resolve;
      this.#rejectFirst = reject;
    });
    const decoder = new LineDecoder(
      (line) => this.#onLine(line),
      () => {
        this.#oversized += 1;
      },
    );
    transport.onData((bytes) => decoder.push(bytes));
    this.closed = new Promise<void>((resolve) => {
      transport.onClose(() => {
        this.#ended = true;
        this.#failAll(new LocalApiError("closed", "the connection closed"));
        resolve();
      });
    });
  }

  send(message: unknown): void {
    this.#transport.write(encodeLine(message));
  }

  firstMessage(): Promise<unknown> {
    return this.#first;
  }

  oversizedLines(): number {
    return this.#oversized;
  }

  // #1643: the requests still waiting for an answer; every one leaves when it settles.
  pendingRequests(): number {
    return this.#pending.size;
  }

  get endpoint(): string {
    return this.#transport.endpoint;
  }

  close(): void {
    this.#transport.close();
  }

  destroy(): void {
    this.#transport.destroy();
  }

  // `onAnswer` runs synchronously on the answer, before the next line is read, so a caller can start tracking the
  // events that follow the response on the same read.
  request<T extends RequestType>(
    type: T,
    params: RequestParams<T>,
    onAnswer?: (data: ResponseData[T]) => void,
  ): Promise<ResponseData[T]> {
    if (this.#ended) return Promise.reject(new LocalApiError("closed", "the connection is closed"));
    const id = String(this.#nextId);
    const message = { id, type, ...params };
    if (lineBytes(message) > LOCAL_INLINE_MAX)
      return Promise.reject(
        new LocalApiError("protocol_violation", "a request line over LOCAL_INLINE_MAX"),
      );
    // Advance only once the request will be sent: #sent() reads every id below #nextId as one that went out (#1645).
    this.#nextId += 1;
    return new Promise<ResponseData[T]>((resolve, reject) => {
      const cancel = this.#deadline.timer(() => {
        if (!this.#pending.delete(id)) return;
        this.#holdExpired(id);
        reject(new LocalApiError("request_timeout", `the owner did not answer ${type} in time`));
      }, this.#deadline.ms);
      this.#pending.set(id, {
        settle: (raw) => {
          cancel();
          let response: ReturnType<typeof validateResponse<T>>;
          try {
            response = validateResponse(raw, type);
          } catch (error) {
            // This request is already off the pending map: settle it here, then let the violation close the rest.
            if (error instanceof LocalApiError) reject(error);
            throw error;
          }
          if (!response.ok) {
            const { code, reason, ...extra } = response.error;
            reject(new LocalApiError(code, reason, extra));
            return;
          }
          onAnswer?.(response.data);
          resolve(response.data);
        },
        fail: (error) => {
          cancel();
          reject(error);
        },
      });
      this.send(message);
    });
  }

  #onLine(line: Uint8Array): void {
    try {
      const message = parseLine(line);
      if (this.#resolveFirst !== undefined) {
        const resolve = this.#resolveFirst;
        this.#resolveFirst = undefined;
        this.#rejectFirst = undefined;
        resolve(message);
        return;
      }
      const type = typeOf(message);
      if (type === "response") return this.#settle(message);
      if (type === "event") return this.#onEvent(validateEvent(message));
      this.#violation("a message that is neither a response nor an event");
    } catch (error) {
      if (!(error instanceof LocalApiError)) throw error;
      this.#violation(error.reason);
    }
  }

  #settle(message: unknown): void {
    const id =
      typeof message === "object" && message !== null ? Reflect.get(message, "id") : undefined;
    if (typeof id !== "string") return this.#violation("a response to no pending request");
    const pending = this.#pending.get(id);
    if (pending === undefined)
      return this.#sent(id) ? undefined : this.#violation("a response to no pending request");
    this.#pending.delete(id);
    pending.settle(message);
  }

  #sent(id: string): boolean {
    if (this.#deadline.expiredHoldMs !== undefined) return this.#expired.has(id);
    return MINTED_ID.test(id) && Number(id) < this.#nextId;
  }

  #holdExpired(id: string): void {
    const holdMs = this.#deadline.expiredHoldMs;
    if (holdMs === undefined) return;
    this.#expired.add(id);
    this.#deadline.timer(() => this.#expired.delete(id), holdMs);
  }

  #violation(detail: string): void {
    this.#failAll(new LocalApiError("protocol_violation", detail));
    this.#transport.destroy();
  }

  #failAll(error: LocalApiError): void {
    this.#rejectFirst?.(error);
    this.#resolveFirst = undefined;
    this.#rejectFirst = undefined;
    for (const pending of this.#pending.values()) pending.fail(error);
    this.#pending.clear();
  }
}
