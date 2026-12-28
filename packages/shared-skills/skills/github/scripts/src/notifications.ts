// The token user's notifications: list, mark read or done, and a thread's subscription (P1 item 3 of #16013).
import { op, s } from "../vendor/surface/index.ts";
import { limitField, reads, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { bool, optStr, str } from "./read.ts";

const threadField = s.string({ description: "Notification thread id (items[].id)." });

export const notificationOps = (gh: GitHub) => ({
  list: op({
    description:
      "Notifications of the token's user, unread only unless all is set, optionally for one repo or since a time: id, reason, unread, the subject (type, title, url) and the repo. Replaces `gh api notifications`.",
    input: s.object({
      all: s.optional(s.boolean({ description: "Include read notifications." })),
      participating: s.optional(s.boolean({ description: "Only where the user participates or is mentioned." })),
      repo: s.optional(s.string({ description: "owner/name to narrow to." })),
      since: s.optional(s.string({ description: "ISO 8601 timestamp." })),
      limit: limitField(50),
    }),
    annotations: reads,
    run: async ({ all, participating, repo, since, limit }) => {
      const max = limit ?? 50;
      const raw = await gh.list(repo === undefined ? "notifications" : `repos/${repo}/notifications`, max + 1, {
        query: { all, participating, since },
      });
      return {
        items: raw.slice(0, max).map((n) => ({
          id: str(n, "id"),
          reason: str(n, "reason"),
          unread: bool(n, "unread"),
          updatedAt: optStr(n, "updated_at"),
          repo: str(n, "repository", "full_name"),
          type: str(n, "subject", "type"),
          title: str(n, "subject", "title"),
          url: optStr(n, "subject", "url"),
        })),
        truncated: raw.length > max,
      };
    },
  }),
  read: op({
    description:
      "Mark one notification thread read, or every notification (lastReadAt or now) when no thread is given. Replaces `gh api -X PATCH notifications/threads/{id}`.",
    input: s.object({
      thread: s.optional(threadField),
      lastReadAt: s.optional(s.string({ description: "Mark everything before this ISO time read." })),
    }),
    annotations: writes,
    run: async ({ thread, lastReadAt }) => {
      if (thread !== undefined) await gh.rest("PATCH", `notifications/threads/${thread}`);
      else await gh.rest("PUT", "notifications", { body: lastReadAt === undefined ? {} : { last_read_at: lastReadAt } });
      return { read: thread ?? "all" };
    },
  }),
  done: op({
    description: "Mark a notification thread done, so it leaves the inbox. Replaces `gh api -X DELETE notifications/threads/{id}`.",
    input: s.object({ thread: threadField }),
    annotations: writes,
    run: async ({ thread }) => {
      await gh.rest("DELETE", `notifications/threads/${thread}`);
      return { done: thread };
    },
  }),
  subscribe: op({
    description:
      "Subscribe to a notification thread, mute it (ignored: true), or with unsubscribe remove the subscription. Replaces `gh api notifications/threads/{id}/subscription`.",
    input: s.object({
      thread: threadField,
      ignored: s.optional(s.boolean()),
      unsubscribe: s.optional(s.boolean()),
    }),
    annotations: writes,
    run: async ({ thread, ignored, unsubscribe }) => {
      if (unsubscribe === true) {
        await gh.rest("DELETE", `notifications/threads/${thread}/subscription`);
        return { thread, subscribed: false, ignored: false };
      }
      const res = await gh.rest("PUT", `notifications/threads/${thread}/subscription`, { body: { ignored: ignored ?? false } });
      return { thread, subscribed: bool(res, "subscribed"), ignored: bool(res, "ignored") };
    },
  }),
});
