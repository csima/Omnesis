// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { gatewayBootBudgetMs } from "./gateway-env.js";
import { loginPortal, portalJson, portalRequest } from "./mcp-oauth-helper.js";
import { MultiCollectorHarness } from "./multi-collector-harness.js";

const command = "/api/authored/v1/command";
const query = "/api/authored/v1/query";

type Page = { id: string; revision: number; markdown: string; archived: boolean };
type Receipt = { page: Page; replayed: boolean };

test(
  "owner edits survive a restart, concurrent writers and undo",
  async () => {
    const gateway = new MultiCollectorHarness({ extraGatewayEnv: { OMNESIS_AUTHORED: "1" } });
    try {
      await gateway.start();
      const url = gateway.gatewayUrl;
      const login = () => loginPortal({ gatewayUrl: url, apiKey: gateway.bootstrapToken });
      let owner = await login();
      const write = (body: unknown) => portalJson<Receipt>(url, owner, command, body);
      const read = (body: unknown) => portalJson<{ pages: Page[] }>(url, owner, query, body);

      const create = {
        op: "create",
        namespace: "decisions",
        slug: "gallery-hours",
        title: "Opening hours for the exhibition",
        markdown: "Keep the gallery open through Sunday.",
        requestId: randomUUID(),
      };
      const badCsrf = { ...owner, csrfToken: "invalid" };
      expect(await portalRequest(url, badCsrf, "POST", command, create)).toMatchObject({
        status: 403,
        // Either CSRF layer may refuse it: the session-origin check or the route guard.
        body: {
          error: expect.stringMatching(
            /^Forbidden: (cross-site request refused|valid portal CSRF token required)$/,
          ),
        },
      });
      await expect(
        gateway.json(command, { method: "POST", body: JSON.stringify(create) }),
      ).rejects.toMatchObject({ status: 403 });
      const initial = await write(create);
      const { id } = initial.page;
      expect(initial).toMatchObject({
        replayed: false,
        page: { id: expect.any(String), revision: 1, archived: false, markdown: create.markdown },
      });

      // Simulate an accepted write whose receipt was lost before a retry.
      await gateway.restartGateway();
      owner = await login();
      expect(await write(create)).toMatchObject({ replayed: true, page: initial.page });
      expect(await read({ op: "list", namespace: create.namespace })).toMatchObject({
        pages: [initial.page],
      });
      // The receipt is bound to its input: the same requestId with another body is refused.
      expect(
        await portalRequest(url, owner, "POST", command, { ...create, markdown: "Changed" }),
      ).toMatchObject({ status: 409, body: { code: "AUTHORED_CONFLICT" } });

      const race = ["First rationale", "Second rationale"].map((markdown) => ({
        op: "patch",
        requestId: randomUUID(),
        id,
        expectedRevision: 1,
        markdown,
      }));
      const results = await Promise.all(
        race.map((body) => portalRequest(url, owner, "POST", command, body)),
      );
      expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
      const winner = race[results.findIndex(({ status }) => status === 200)];
      const loser = race[results.findIndex(({ status }) => status === 409)];
      expect(results.find(({ status }) => status === 409)?.body).toMatchObject({
        code: "AUTHORED_CONFLICT",
      });
      // The refused writer left no receipt, so its retry is still a stale write.
      expect(await portalRequest(url, owner, "POST", command, loser)).toMatchObject({
        status: 409,
        body: { code: "AUTHORED_CONFLICT" },
      });
      const current = await portalJson<{ page: Page }>(url, owner, query, { op: "get", id });
      expect(current.page).toMatchObject({ id, revision: 2, markdown: winner.markdown });

      const change = (op: string, expectedRevision: number, targetRevision?: number) =>
        write({
          op,
          id,
          expectedRevision,
          targetRevision,
          requestId: randomUUID(),
          reason: "Test",
        });
      expect((await change("archive", 2)).page).toMatchObject({ id, revision: 3, archived: true });
      expect((await change("restore", 3)).page).toMatchObject({ id, revision: 4, archived: false });
      expect((await change("revert", 4, 1)).page).toMatchObject({
        id,
        revision: 5,
        markdown: create.markdown,
        archived: false,
      });
      const { pages } = await read({ op: "history", id });
      expect(pages.map((p) => p.revision)).toEqual([5, 4, 3, 2, 1]);
      expect(pages[3]).toMatchObject({ markdown: winner.markdown });
      expect(pages[4]).toMatchObject({ markdown: create.markdown });
    } finally {
      await gateway.destroy();
    }
  },
  3 * gatewayBootBudgetMs(),
);
