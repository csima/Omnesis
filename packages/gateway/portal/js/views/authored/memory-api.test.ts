// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { afterEach, describe, expect, test, vi } from "vitest";
const apiFetch = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock("../../api.js", () => ({ apiFetch }));
import {
  AUTHORED_COMMAND_PATH,
  AUTHORED_QUERY_PATH,
  AuthoredError,
  authoredCapabilities,
  graphAuthored,
  isAuthoredEdge,
  listAuthored,
  relateAuthored,
  // @ts-expect-error — portal is plain JS without sibling declarations.
} from "./api.js";

const page = {
  id: "auth_fictional_1",
  namespace: "memory",
  slug: "office-wifi-0a1b2c3d",
  title: "Office wifi",
  markdown: "Second floor.",
  revision: 3,
  archived: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
  kind: "fact",
  visibility: "owner",
};

const edge = {
  id: "edge_fictional_1",
  fromId: "auth_fictional_1",
  toId: "auth_fictional_2",
  predicate: "about",
  label: "about",
  visibility: "owner",
  direction: "out",
  peer: { id: "auth_fictional_2", namespace: "memory", slug: "sam", title: "Sam Rivera", kind: "person", visibility: "owner" },
  createdAt: 1_700_000_200_000,
  updatedAt: 1_700_000_200_000,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const sent = () => JSON.parse(String((apiFetch.mock.lastCall![1] as RequestInit).body));

afterEach(() => apiFetch.mockReset());

describe("typed list filters", () => {
  test("kind and occurredOn are sent only when given", async () => {
    apiFetch.mockResolvedValueOnce(json({ pages: [page] }));
    await listAuthored({ kind: "journal", occurredOn: "2026-06-03" });
    expect(sent()).toEqual({ op: "list", kind: "journal", occurredOn: "2026-06-03" });

    apiFetch.mockResolvedValueOnce(json({ pages: [] }));
    await listAuthored({ kind: "", occurredOn: undefined });
    expect(sent()).toEqual({ op: "list" });
  });
});

describe("graphAuthored", () => {
  test("asks for one record's edges, optionally as of a day, and drops malformed ones", async () => {
    apiFetch.mockResolvedValueOnce(json({ edges: [edge, { fromId: "x" }, { ...edge, validFrom: "June" }] }));
    expect(await graphAuthored("auth_fictional_1", { asOf: "2026-06-03" })).toEqual([edge]);
    expect(apiFetch.mock.lastCall![0]).toBe(AUTHORED_QUERY_PATH);
    expect(sent()).toEqual({ op: "graph", id: "auth_fictional_1", asOf: "2026-06-03" });

    apiFetch.mockResolvedValueOnce(json({ edges: [] }));
    await graphAuthored("auth_fictional_1");
    expect(sent()).toEqual({ op: "graph", id: "auth_fictional_1" });
  });

  test("an answer without edges is unexpected", async () => {
    apiFetch.mockResolvedValueOnce(json({ pages: [] }));
    await expect(graphAuthored("auth_fictional_1")).rejects.toMatchObject({ kind: "unexpected" });
  });

  test("isAuthoredEdge checks endpoints, predicate and days", () => {
    expect(isAuthoredEdge(edge)).toBe(true);
    expect(isAuthoredEdge({ ...edge, predicate: "" })).toBe(false);
    expect(isAuthoredEdge({ ...edge, label: 7 })).toBe(false);
    expect(isAuthoredEdge({ ...edge, validTo: "2026-06-03" })).toBe(true);
    expect(isAuthoredEdge(null)).toBe(false);
  });
});

describe("relateAuthored", () => {
  test("posts link and unlink to the command route and returns the source's new revision", async () => {
    apiFetch.mockResolvedValueOnce(json({ page: { ...page, revision: 4 }, replayed: false, edge }));
    const command = { op: "link", id: page.id, expectedRevision: 3, toId: edge.toId, predicate: "about", requestId: "req-1" };
    await expect(relateAuthored(command)).resolves.toEqual({ page: { ...page, revision: 4 }, replayed: false });
    expect(apiFetch.mock.lastCall![0]).toBe(AUTHORED_COMMAND_PATH);
    expect(sent()).toEqual(command);
  });

  test("a missing page comes back as null so the caller reloads", async () => {
    apiFetch.mockResolvedValueOnce(json({ replayed: true }));
    await expect(relateAuthored({ op: "unlink", id: "a", expectedRevision: 1, toId: "b", predicate: "about" }))
      .resolves.toEqual({ page: null, replayed: true });
  });

  test("refuses any other command without a request", async () => {
    await expect(relateAuthored({ op: "create" })).rejects.toBeInstanceOf(AuthoredError);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  test("a conflict is classified for the caller", async () => {
    apiFetch.mockResolvedValueOnce(json({ error: "Conflict.", code: "AUTHORED_CONFLICT" }, 409));
    await expect(relateAuthored({ op: "link", id: "a", expectedRevision: 1, toId: "b", predicate: "about" }))
      .rejects.toMatchObject({ kind: "conflict" });
  });
});

describe("authoredCapabilities", () => {
  test("returns the description on a 200 with a version", async () => {
    const capabilities = { version: 1, kinds: ["decision", "fact"], query: ["graph"], command: ["link", "unlink"] };
    apiFetch.mockResolvedValueOnce(json({ capabilities }));
    await expect(authoredCapabilities()).resolves.toEqual(capabilities);
    expect(sent()).toEqual({ op: "capabilities" });
  });

  test.each([
    ["a 404", () => new Response("Not found", { status: 404 })],
    ["a 403", () => json({ error: "Forbidden." }, 403)],
    ["no version", () => json({ capabilities: { kinds: ["fact"] } })],
    ["an array", () => json({ capabilities: [] })],
    ["unreadable JSON", () => new Response("{", { status: 200 })],
  ])("fails closed on %s", async (_name, answer) => {
    apiFetch.mockResolvedValueOnce(answer());
    await expect(authoredCapabilities()).resolves.toBeNull();
  });

  test("fails closed when the request throws", async () => {
    apiFetch.mockRejectedValueOnce(new TypeError("offline"));
    await expect(authoredCapabilities()).resolves.toBeNull();
  });
});
