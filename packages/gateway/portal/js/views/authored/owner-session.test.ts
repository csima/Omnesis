// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { afterEach, describe, expect, test, vi } from "vitest";

// @ts-expect-error — portal modules are plain JS without sibling declarations.
import { checkSession } from "../../api.js";
// @ts-expect-error — portal modules are plain JS without sibling declarations.
import { AUTHORED_QUERY_PATH, historyAuthored, probeAuthored } from "./api.js";

afterEach(() => vi.unstubAllGlobals());

const PAGE = {
  id: "page-1",
  namespace: "research",
  slug: "field-notes",
  title: "Fictional field notes",
  markdown: "# Fictional field notes\n\nSynthetic body.",
  revision: 2,
  archived: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
};

const CAPABILITIES = {
  version: 1,
  query: ["get", "history", "list"],
  command: ["create", "patch", "archive", "restore", "revert"],
  historyAuthorship: true,
  limits: { title: 200, markdown: 65_536, reason: 500 },
};

function stubFetch(answer: (body: Record<string, unknown>) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    if (input === "/portal/api/session") {
      return Response.json({ authenticated: true, scope: ["admin"], csrfToken: "fictional-csrf" });
    }
    return answer(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function authoredCalls(fetchMock: ReturnType<typeof stubFetch>) {
  return fetchMock.mock.calls
    .filter(([input]) => input === AUTHORED_QUERY_PATH)
    .map(([, init]) => init as RequestInit);
}

describe("probeAuthored", () => {
  test("asks only for the owner's capabilities, with the session's CSRF token", async () => {
    const fetchMock = stubFetch(() => Response.json({ capabilities: CAPABILITIES }));
    await checkSession();
    await expect(probeAuthored()).resolves.toBe(true);
    const calls = authoredCalls(fetchMock);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ op: "capabilities" });
    expect(calls[0]!.headers).toMatchObject({ "X-Omnesis-CSRF": "fictional-csrf" });
  });

  test("never lists records, so no page body is fetched to decide", async () => {
    const fetchMock = stubFetch((body) =>
      body.op === "list" ? Response.json({ pages: [PAGE] }) : Response.json({ capabilities: CAPABILITIES }),
    );
    await probeAuthored();
    for (const init of authoredCalls(fetchMock)) {
      expect(JSON.parse(String(init.body)).op).not.toBe("list");
    }
  });

  test.each([
    ["the route is not mounted", () => new Response("Not found", { status: 404 })],
    [
      "a gateway without the capability query",
      () => Response.json({ error: "AUTHORED_INVALID", code: "AUTHORED_INVALID" }, { status: 400 }),
    ],
    ["a gateway error", () => Response.json({ error: "Internal error." }, { status: 500 })],
    ["a 200 that is not a capability description", () => Response.json({ pages: [PAGE] })],
    ["a capability description without a version", () => Response.json({ capabilities: {} })],
    ["a body that is not JSON", () => new Response("<html>", { status: 200 })],
  ])("keeps the editor hidden when %s", async (_label, answer) => {
    stubFetch(answer);
    await expect(probeAuthored()).resolves.toBe(false);
  });

  test("keeps the editor hidden when the gateway can't be reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("network down");
      }),
    );
    await expect(probeAuthored()).resolves.toBe(false);
  });
});

describe("historyAuthored", () => {
  test("keeps the owner's actorId and reason on each revision", async () => {
    stubFetch(() =>
      Response.json({
        pages: [
          { ...PAGE, actorId: "owner", reason: "Synthetic <b>reason</b>" },
          { ...PAGE, revision: 1, actorId: "mcp:fictional-connection" },
        ],
      }),
    );
    const pages = await historyAuthored("page-1");
    expect(pages).toEqual([
      { ...PAGE, actorId: "owner", reason: "Synthetic <b>reason</b>" },
      { ...PAGE, revision: 1, actorId: "mcp:fictional-connection" },
    ]);
    expect(pages[1]).not.toHaveProperty("reason");
  });

  test("returns plain revisions when the history carries no authorship", async () => {
    stubFetch(() => Response.json({ pages: [PAGE] }));
    const [page] = await historyAuthored("page-1");
    expect(page).toEqual(PAGE);
    expect(page).not.toHaveProperty("actorId");
    expect(page).not.toHaveProperty("reason");
  });

  test("drops authorship fields that are not strings", async () => {
    stubFetch(() => Response.json({ pages: [{ ...PAGE, actorId: { id: "x" }, reason: 7 }] }));
    const [page] = await historyAuthored("page-1");
    expect(page).toEqual(PAGE);
  });
});
