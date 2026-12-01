// The merge queue: add a PR, remove it, and read the queue of a branch (P1 item 1 of #16013).
import { op, s, SurfaceError } from "../vendor/surface/index.ts";
import { numberField, reads, repoField, writes } from "./fields.ts";
import type { GitHub } from "./http.ts";
import { pullNodeId } from "./pulls-read.ts";
import { at, bool, nodes, num, optNum, optStr, str } from "./read.ts";

export const mergeQueueOps = (gh: GitHub) => ({
  enqueue: op({
    description:
      "Add a PR to its base branch's merge queue (the repository must have one), pinned to expectedHeadSha when given. Replaces `gh pr merge --merge-queue` / the Merge when ready button.",
    input: s.object({ repo: repoField, number: numberField, expectedHeadSha: s.optional(s.string()), jump: s.optional(s.boolean({ description: "Put it at the front (needs admin)." })) }),
    annotations: writes,
    run: async ({ repo, number, expectedHeadSha, jump }) => {
      const r = await gh.repo(repo);
      const pr = await pullNodeId(gh, r.full, number);
      const data = await gh
        .graphql("mutation($id:ID!,$oid:GitObjectID,$jump:Boolean){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$oid,jump:$jump}){mergeQueueEntry{position state}}}", {
          id: pr.id,
          oid: expectedHeadSha ?? null,
          jump: jump ?? false,
        })
        .catch((e: unknown) => {
          if (e instanceof SurfaceError && /merge queue/i.test(e.message) && /not|disabled|enabled/i.test(e.message))
            throw new SurfaceError("conflict", e.message, "this branch has no merge queue; merge with pr.merge instead");
          throw e;
        });
      return {
        repo: r.full,
        number,
        position: optNum(data, "enqueuePullRequest", "mergeQueueEntry", "position"),
        state: optStr(data, "enqueuePullRequest", "mergeQueueEntry", "state"),
      };
    },
  }),
  dequeue: op({
    description: "Remove a PR from the merge queue.",
    input: s.object({ repo: repoField, number: numberField }),
    annotations: writes,
    run: async ({ repo, number }) => {
      const r = await gh.repo(repo);
      const pr = await pullNodeId(gh, r.full, number);
      await gh.graphql("mutation($id:ID!){dequeuePullRequest(input:{id:$id}){mergeQueueEntry{state}}}", { id: pr.id });
      return { repo: r.full, number, queued: false };
    },
  }),
  queue: op({
    description: "The merge queue of a branch (default branch when omitted): each entry's PR, position, state and enqueue time.",
    input: s.object({ repo: repoField, branch: s.optional(s.string()) }),
    annotations: reads,
    run: async ({ repo, branch }) => {
      const r = await gh.repo(repo);
      const data = await gh.graphql(
        "query($owner:String!,$name:String!,$branch:String){repository(owner:$owner,name:$name){mergeQueue(branch:$branch){url entries(first:100){pageInfo{hasNextPage} nodes{position state enqueuedAt pullRequest{number title headRefOid}}}}}}",
        { owner: r.owner, name: r.name, branch: branch ?? null },
      );
      const q = at(data, "repository", "mergeQueue");
      return {
        repo: r.full,
        enabled: q !== null && q !== undefined,
        truncated: bool(q, "entries", "pageInfo", "hasNextPage"),
        url: optStr(q, "url"),
        items: nodes(q, "entries").map((e) => ({
          number: num(e, "pullRequest", "number"),
          title: str(e, "pullRequest", "title"),
          headSha: str(e, "pullRequest", "headRefOid"),
          position: num(e, "position"),
          state: str(e, "state"),
          enqueuedAt: optStr(e, "enqueuedAt"),
        })),
      };
    },
  }),
});
