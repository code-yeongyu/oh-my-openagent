import { describe, expect, test } from "bun:test";
import { createClient } from "../sdk.ts";
import { fakeDeps, json, on, type Route, type Seen } from "./fake.ts";

const client = (routes: readonly Route[]) => {
  const fake = fakeDeps(routes);
  return { gh: createClient(fake.deps), seen: fake.seen };
};
const where = (r: Seen | undefined) => (r === undefined ? "" : `${r.method} ${new URL(r.url).pathname}`);

describe("repository collaborators", () => {
  test("addCollaborator sends GitHub's name for the permission and reports the pending invitation", async () => {
    // given
    const { gh, seen } = client([
      on("PUT", /\/collaborators\/halloncream$/, () =>
        json({ id: 42, invitee: { login: "halloncream" }, permissions: "write", created_at: "2026-12-03T00:00:00Z" }, 201),
      ),
    ]);

    // when
    const out = await gh.repo.addCollaborator({ repo: "acme/widgets", user: "halloncream", permission: "write" });

    // then
    expect(where(seen[0])).toBe("PUT /repos/acme/widgets/collaborators/halloncream");
    expect(seen[0]?.body).toEqual({ permission: "push" });
    expect(out).toEqual({ repo: "acme/widgets", user: "halloncream", status: "invited", invitation: 42, permission: "write" });
  });

  test("addCollaborator without a permission sends no body and reports access GitHub granted at once", async () => {
    // given
    const { gh, seen } = client([on("PUT", /\/collaborators\/ann$/, () => new Response(null, { status: 204 }))]);

    // when
    const out = await gh.repo.addCollaborator({ repo: "acme/widgets", user: "ann" });

    // then
    expect(seen[0]?.body).toBeUndefined();
    expect(out).toEqual({ repo: "acme/widgets", user: "ann", status: "active" });
  });

  test("removeCollaborator deletes the user's access", async () => {
    // given
    const { gh, seen } = client([on("DELETE", /\/collaborators\/ann$/, () => new Response(null, { status: 204 }))]);

    // when
    const out = await gh.repo.removeCollaborator({ repo: "acme/widgets", user: "ann" });

    // then
    expect(where(seen[0])).toBe("DELETE /repos/acme/widgets/collaborators/ann");
    expect(out).toEqual({ repo: "acme/widgets", user: "ann", removed: true });
  });

  test("invitations lists who is still invited, with the permission and whether it expired", async () => {
    // given
    const { gh, seen } = client([
      on("GET", /\/repos\/acme\/widgets\/invitations/, () =>
        json([{ id: 42, invitee: { login: "halloncream" }, permissions: "write", created_at: "2026-12-03T00:00:00Z", expired: false }]),
      ),
    ]);

    // when
    const out = await gh.repo.invitations({ repo: "acme/widgets" });

    // then
    expect(where(seen[0])).toBe("GET /repos/acme/widgets/invitations");
    expect(out).toEqual({
      repo: "acme/widgets",
      items: [{ id: 42, user: "halloncream", permission: "write", createdAt: "2026-12-03T00:00:00Z", expired: false }],
      truncated: false,
    });
  });
});
