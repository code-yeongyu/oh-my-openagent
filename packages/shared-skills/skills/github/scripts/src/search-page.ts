import type { GitHub, Request } from "./http.ts";
import { at, num } from "./read.ts";

export const searchPage = async (
  gh: GitHub,
  path: string,
  max: number,
  query: NonNullable<Request["query"]>,
  accept?: string,
) => {
  let total = 0;
  let incomplete = false;
  let first = true;
  const raw = await gh.list(path, Math.max(1, Math.min(max, 1000)), {
    query,
    key: "items",
    ...(accept === undefined ? {} : { accept }),
    onPage: (body) => {
      if (first) {
        total = num(body, "total_count");
        first = false;
      }
      incomplete ||= at(body, "incomplete_results") === true;
    },
  });
  const items = raw.slice(0, Math.max(0, max));
  return { raw: items, total, incomplete, truncated: incomplete || total > items.length };
};
