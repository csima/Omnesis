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

test(
  "an owner can link a dated journal entry to a memory, restart and forget it",
  async () => {
    const gateway = new MultiCollectorHarness({ extraGatewayEnv: { OMNESIS_AUTHORED: "1" } });
    try {
      await gateway.start();
      const url = gateway.gatewayUrl;
      const login = () => loginPortal({ gatewayUrl: url, apiKey: gateway.bootstrapToken });
      let owner = await login();
      const write = (body: unknown) => portalJson<Receipt>(url, owner, command, body);
      const graph = (id: string) =>
        portalJson<{ edges: unknown[] }>(url, owner, query, { op: "graph", id });
      const occurredOn = "2024-02-29";
      const entry = {
        op: "create",
        kind: "journal",
        occurredOn,
        namespace: "journal",
        slug: "evening-rehearsal",
        title: "Evening rehearsal",
        markdown: "I prefer to rehearse in the smaller studio.",
        requestId: randomUUID(),
      };
      expect(
        await portalRequest(url, owner, "POST", command, { ...entry, occurredOn: "2023-02-29" }),
      ).toMatchObject({ status: 400 });
      const { page: journal } = await write(entry);
      const { page: memory } = await write({
        op: "create",
        namespace: "memory",
        kind: "preference",
        slug: "studio",
        title: "Rehearsal space",
        markdown: "Use the smaller studio for rehearsals.",
        requestId: randomUUID(),
      });
      expect(journal).toMatchObject({ kind: "journal", visibility: "owner", occurredOn });
      expect(memory).toMatchObject({ kind: "preference", visibility: "owner" });
      const relation = {
        op: "link",
        id: memory.id,
        expectedRevision: memory.revision,
        toId: journal.id,
        predicate: "mentions",
        label: "Mentions",
        requestId: randomUUID(),
      };
      const linked = await write(relation);
      expect(linked.page.revision).toBe(memory.revision + 1);
      await gateway.restartGateway();
      owner = await login();
      expect(await write(relation)).toMatchObject({ replayed: true, page: linked.page });
      const edge = { fromId: memory.id, toId: journal.id, predicate: relation.predicate };
      for (const id of [memory.id, journal.id]) {
        expect(await graph(id)).toMatchObject({ edges: [edge] });
      }

      await write({
        op: "archive",
        id: memory.id,
        expectedRevision: linked.page.revision,
        requestId: randomUUID(),
      });
      expect(await graph(journal.id)).toMatchObject({ edges: [] });
      const diary = (date: string) =>
        portalJson<{ pages: Page[] }>(url, owner, query, {
          op: "list",
          kind: "journal",
          occurredOn: date,
        });
      expect((await diary(occurredOn)).pages).toMatchObject([journal]);
      expect((await diary("2024-03-01")).pages).toEqual([]);
    } finally {
      await gateway.destroy();
    }
  },
  3 * gatewayBootBudgetMs(),
);

test(
  "a journal suggestion needs approval and current evidence before it becomes a memory",
  async () => {
    const gateway = new MultiCollectorHarness({
      extraGatewayEnv: { OMNESIS_AUTHORED: "1", OMNESIS_AUTHORED_RECALL: "1" },
    });
    try {
      await gateway.start();
      const url = gateway.gatewayUrl;
      const owner = await loginPortal({ gatewayUrl: url, apiKey: gateway.bootstrapToken });
      const recallRead = "/api/authored/v1/recall/query";
      const recallWrite = "/api/authored/v1/recall/command";
      const post = <T>(path: string, body: unknown) => portalJson<T>(url, owner, path, body);
      const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      const { page: entry } = await post<Receipt>(command, {
        op: "create",
        kind: "journal",
        namespace: "journal",
        occurredOn: day,
        slug: "orchard",
        title: "Orchard walk",
        markdown: "I prefer apricots to peaches.",
        requestId: randomUUID(),
      });
      const search = () =>
        post<{ hits: unknown[] }>(recallRead, {
          op: "search",
          text: "apricots",
          scopes: ["memory"],
        });
      expect((await search()).hits).toEqual([]);
      const settings = { op: "settings", daily: true, timeZone: "UTC", requestId: randomUUID() };
      expect(
        await portalRequest(url, { ...owner, csrfToken: "invalid" }, "POST", recallWrite, settings),
      ).toMatchObject({ status: 403 });
      await post(recallWrite, settings);
      const readDay = () =>
        post<{ daily: { journalPageId: string; proposalIds: string[] } }>(recallRead, {
          op: "daily",
          date: day,
        });
      const { daily } = await readDay();
      expect(daily.journalPageId).toBeTruthy();
      expect(daily.journalPageId).not.toBe(entry.id);
      expect(daily.proposalIds).toHaveLength(1);
      expect((await readDay()).daily.journalPageId).toBe(daily.journalPageId);
      expect((await search()).hits).toEqual([]);
      const accept = { op: "accept", id: daily.proposalIds[0], requestId: randomUUID() };
      const { page } = await post<Receipt>(recallWrite, accept);
      expect(page).toMatchObject({ kind: "preference", visibility: "owner" });
      expect(await post<Receipt>(recallWrite, accept)).toMatchObject({ replayed: true, page });
      expect((await search()).hits).toHaveLength(1);
      const { proposal } = await post<{ proposal: { id: string } }>(recallWrite, {
        op: "propose",
        requestId: randomUUID(),
        kind: "note",
        title: "Another note",
        markdown: "Choose fruit for the next walk.",
        evidence: [{ source: "authored", pageId: entry.id, revision: entry.revision }],
      });
      await post(command, {
        op: "patch",
        id: entry.id,
        expectedRevision: entry.revision,
        markdown: "I prefer plums.",
        requestId: randomUUID(),
      });
      expect(
        await portalRequest(url, owner, "POST", recallWrite, {
          op: "accept",
          id: proposal.id,
          requestId: randomUUID(),
        }),
      ).toMatchObject({ status: 409 });
      await post(command, {
        op: "archive",
        id: page.id,
        expectedRevision: page.revision,
        requestId: randomUUID(),
      });
      expect((await search()).hits).toEqual([]);
    } finally {
      await gateway.destroy();
    }
  },
  3 * gatewayBootBudgetMs(),
);
