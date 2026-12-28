// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The recall client speaks only the two owner routes under the portal
 * session's CSRF header, fails the way the authored client does, and never
 * hands the panels an answer it does not understand. All data is fictional.
 */

import { afterEach, describe, expect, test, vi } from "vitest";

// @ts-expect-error — portal modules are plain JS without sibling declarations.
import { checkSession } from "../../api.js";
// @ts-expect-error — portal modules are plain JS without sibling declarations.
import { AuthoredError } from "../authored/api.js";
import {
  RECALL_COMMAND_PATH,
  RECALL_QUERY_PATH,
  acceptProposal,
  dailyStatus,
  listProposals,
  recallCapabilities,
  recallEvidence,
  runDigest,
  saveRecallSettings,
  searchRecall,
  // @ts-expect-error — portal modules are plain JS without sibling declarations.
} from "./recall-api.js";

afterEach(() => vi.unstubAllGlobals());

const REF = { source: "authored", pageId: "pg_fictional_1", revision: 2 };
const HIT = { ref: REF, scope: "memory", title: "Call notes", snippet: "Maya Reeves prefers mornings", score: 0.9, updatedAt: 1_767_000_000_000 };
const PAGE = {
  id: "pg_fictional_2",
  namespace: "memory",
  slug: "maya-reeves-mornings",
  title: "Maya Reeves prefers mornings",
  markdown: "Prefers calls before 10:00.",
  revision: 1,
  archived: false,
  createdAt: 1_767_000_000_000,
  updatedAt: 1_767_000_000_000,
};
const PROPOSAL = {
  id: "prop_000000000000000000000001",
  status: "accepted",
  origin: "owner",
  kind: "fact",
  title: PAGE.title,
  markdown: PAGE.markdown,
  evidence: [{ ...REF, status: "current" }],
  createdAt: 1_767_000_000_000,
  pageId: PAGE.id,
};

function stubFetch(answer: (body: Record<string, unknown>, path: string) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    if (input === "/portal/api/session") {
      return Response.json({ authenticated: true, scope: ["admin"], csrfToken: "fictional-csrf" });
    }
    return answer(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>, input);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const callsTo = (fetchMock: ReturnType<typeof stubFetch>, path: string) =>
  fetchMock.mock.calls.filter(([input]) => input === path).map(([, init]) => init as RequestInit);

describe("recallCapabilities", () => {
  test("posts the capability query with the session's CSRF token", async () => {
    const fetchMock = stubFetch(() => Response.json({ capabilities: { version: 1, query: ["search"], command: [] } }));
    await checkSession();
    await expect(recallCapabilities()).resolves.toEqual({ version: 1, query: ["search"], command: [] });
    const [call] = callsTo(fetchMock, RECALL_QUERY_PATH);
    expect(call!.method).toBe("POST");
    expect(JSON.parse(String(call!.body))).toEqual({ op: "capabilities" });
    expect(call!.headers).toMatchObject({ "X-Omnesis-CSRF": "fictional-csrf" });
  });

  test.each([
    ["routes not mounted", () => new Response("Not found", { status: 404 })],
    ["not the owner", () => Response.json({ error: "Forbidden", code: "AUTHORED_FORBIDDEN" }, { status: 403 })],
    ["a gateway error", () => Response.json({ error: "Internal" }, { status: 500 })],
    ["a body that is not a description", () => Response.json({ hits: [] })],
    ["HTML", () => new Response("<html>", { status: 200 })],
  ])("is null (panels hidden) when %s", async (_label, answer) => {
    stubFetch(answer);
    await expect(recallCapabilities()).resolves.toBeNull();
  });

  test("is null when the gateway can't be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    await expect(recallCapabilities()).resolves.toBeNull();
  });
});

describe("searchRecall", () => {
  test("sends only what was asked and drops hits it does not understand", async () => {
    const fetchMock = stubFetch(() => Response.json({
      hits: [HIT, { ...HIT, scope: "web" }, { nonsense: true }],
      sources: { memory: "ok", journal: "ok", sources: "unavailable" },
    }));
    const result = await searchRecall({ text: "maya", scopes: ["memory"], limit: 20 });
    expect(JSON.parse(String(callsTo(fetchMock, RECALL_QUERY_PATH)[0]!.body))).toEqual({ op: "search", text: "maya", scopes: ["memory"], limit: 20 });
    expect(result).toEqual({ hits: [HIT], sources: { memory: "ok", journal: "ok", sources: "unavailable" } });
  });

  test("a body without hits is an error, not an empty result", async () => {
    stubFetch(() => Response.json({ pages: [] }));
    await expect(searchRecall({ text: "maya" })).rejects.toMatchObject({ kind: "unexpected" });
  });

  test("a refusal keeps its kind and the gateway's words as detail", async () => {
    stubFetch(() => Response.json({ error: "text too long", code: "AUTHORED_INVALID" }, { status: 400 }));
    const error = await searchRecall({ text: "maya" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthoredError);
    expect(error).toMatchObject({ kind: "invalid" });
  });

  test("an abort stays an abort, so the panel can ignore it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("aborted", "AbortError"); }));
    await expect(searchRecall({ text: "maya" }, { signal: new AbortController().signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  test("a network failure is the network kind and retryable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    await expect(searchRecall({ text: "maya" })).rejects.toMatchObject({ kind: "network", retryable: true });
  });
});

describe("recallEvidence", () => {
  test("sends only well-formed refs and returns evidence in the same order", async () => {
    const fetchMock = stubFetch(() => Response.json({ evidence: [{ ...REF, status: "changed", title: "Call notes" }] }));
    await expect(recallEvidence([{ ...REF, status: "x" }, { source: "web" }])).resolves.toEqual([{ ...REF, status: "changed", title: "Call notes" }]);
    expect(JSON.parse(String(callsTo(fetchMock, RECALL_QUERY_PATH)[0]!.body)).refs).toEqual([{ ...REF, status: "x" }]);
  });

  test("asks nothing for no refs", async () => {
    const fetchMock = stubFetch(() => Response.json({ evidence: [] }));
    await expect(recallEvidence([])).resolves.toEqual([]);
    expect(callsTo(fetchMock, RECALL_QUERY_PATH)).toHaveLength(0);
  });

  test("evidence that does not line up with the refs is an error", async () => {
    stubFetch(() => Response.json({ evidence: [] }));
    await expect(recallEvidence([REF])).rejects.toMatchObject({ kind: "unexpected" });
    stubFetch(() => Response.json({ evidence: [{ ...REF, status: "maybe" }] }));
    await expect(recallEvidence([REF])).rejects.toMatchObject({ kind: "unexpected" });
  });
});

describe("commands", () => {
  test("accept posts to the command route and returns the page it wrote", async () => {
    const fetchMock = stubFetch(() => Response.json({ proposal: PROPOSAL, page: PAGE, replayed: false }));
    await expect(acceptProposal({ requestId: "r-1", id: PROPOSAL.id })).resolves.toEqual({ proposal: PROPOSAL, page: PAGE, replayed: false });
    expect(JSON.parse(String(callsTo(fetchMock, RECALL_COMMAND_PATH)[0]!.body))).toEqual({ op: "accept", requestId: "r-1", id: PROPOSAL.id });
  });

  test("a stale accept is a conflict", async () => {
    stubFetch(() => Response.json({ error: "evidence changed", code: "AUTHORED_CONFLICT" }, { status: 409 }));
    await expect(acceptProposal({ requestId: "r-1", id: PROPOSAL.id })).rejects.toMatchObject({ kind: "conflict" });
  });

  test("an accept without a page is not trusted", async () => {
    stubFetch(() => Response.json({ proposal: PROPOSAL }));
    await expect(acceptProposal({ requestId: "r-1", id: PROPOSAL.id })).rejects.toMatchObject({ kind: "unexpected" });
  });

  test("settings and digest validate their answers", async () => {
    stubFetch((body) => body.op === "settings"
      ? Response.json({ settings: { daily: true, timeZone: "UTC" } })
      : Response.json({ daily: { date: "2026-03-09", status: "written", proposalIds: [], itemCount: 2 } }));
    await expect(saveRecallSettings({ requestId: "r-2", daily: true, timeZone: "UTC" })).resolves.toEqual({ daily: true, timeZone: "UTC" });
    await expect(runDigest({ requestId: "r-3", date: "2026-03-09" })).resolves.toMatchObject({ status: "written" });
    stubFetch(() => Response.json({ daily: { date: "yesterday", status: "written", proposalIds: [], itemCount: 2 } }));
    await expect(dailyStatus("2026-03-09")).rejects.toMatchObject({ kind: "unexpected" });
  });

  test("listProposals drops malformed proposals", async () => {
    stubFetch(() => Response.json({ proposals: [PROPOSAL, { ...PROPOSAL, status: "maybe" }] }));
    await expect(listProposals({ limit: 100 })).resolves.toEqual({ proposals: [PROPOSAL] });
  });

  test("listProposals asks for one proposal by id and page, and leaves out what was not asked", async () => {
    const fetchMock = stubFetch(() => Response.json({ proposals: [PROPOSAL] }));
    await listProposals({ status: "accepted", id: PROPOSAL.id, pageId: "pg_kept", limit: 1 });
    await listProposals({ status: "pending" });
    const bodies = callsTo(fetchMock, RECALL_QUERY_PATH).map((init) => JSON.parse(String(init.body)));
    expect(bodies).toEqual([
      { op: "proposals", status: "accepted", id: PROPOSAL.id, pageId: "pg_kept", limit: 1 },
      { op: "proposals", status: "pending" },
    ]);
  });
});
