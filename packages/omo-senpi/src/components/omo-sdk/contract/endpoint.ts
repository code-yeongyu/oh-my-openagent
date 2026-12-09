/**
 * A non-default engine endpoint, by its paths only (security design 4.4, 5.6): the transport reads the credential under
 * `key_root` and never returns it. A plain type, so omo-ai's published declarations reach no schema library (#15641).
 */
export type Endpoint = { readonly socket?: string; readonly key_root?: string }
