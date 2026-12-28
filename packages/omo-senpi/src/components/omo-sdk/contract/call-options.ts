/** What a call that can wait takes (design 4.4); a call whose input already names `deadline_ms` takes the signal only. */
export type CallOptions = { readonly signal?: AbortSignal; readonly deadline_ms?: number }
