/**
 * The names `json_schema` travels under (`structured-output.ts`): the `open_session` context key, the session entry that
 * keeps the schema, the per-turn result entry thread_read reports, and the FAP request line. Kept apart from the receiver
 * so the readers and the open context (which ship in the SDK bundles) carry no schema checker.
 */
export const JSON_SCHEMA_CONTEXT_KEY = "json_schema"
export const JSON_SCHEMA_ENTRY = "omo-json-schema"
export const STRUCTURED_OUTPUT_ENTRY = "omo-structured-output"
export const STRUCTURED_OUTPUT_ASK =
  "Answer with one JSON value that satisfies this schema, in a fenced json block at the end of your reply:"
