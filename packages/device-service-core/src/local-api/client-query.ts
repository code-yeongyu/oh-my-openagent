// Vendored from sisyphuslabs/omo-relay-daemon@dbc3ff7841c93b901476842f242d4bc9fb711604 packages/local-api/src/client-query.ts
import type { Settle } from "./client-listing.ts";
import { LocalApiError } from "./errors.ts";

// #1643: a read or listing lasts from its request to its last event. The caller's signal ends it early: the caller is
// rejected `aborted`, its watch is dropped (a later event for its query id is ignored) or never registered when the
// answer comes after the abort, and the listener on the signal is removed whichever way the query ends.
export const followQuery = <T>(
  signal: AbortSignal | undefined,
  start: (settle: Settle<T>, live: (query_id: string) => boolean) => void,
  drop: (query_id: string) => void,
): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const aborted = (): LocalApiError =>
      new LocalApiError("aborted", "the caller aborted the query");
    if (signal?.aborted === true) return reject(aborted());
    let ended = false;
    let query: string | undefined;
    const end = (): boolean => {
      if (ended) return false;
      ended = true;
      signal?.removeEventListener("abort", onAbort);
      return true;
    };
    const onAbort = (): void => {
      if (!end()) return;
      if (query !== undefined) drop(query);
      reject(aborted());
    };
    signal?.addEventListener("abort", onAbort);
    start(
      {
        resolve: (value) => {
          if (end()) resolve(value);
        },
        reject: (error) => {
          if (end()) reject(error);
        },
      },
      (query_id) => {
        query = query_id;
        return !ended;
      },
    );
  });
