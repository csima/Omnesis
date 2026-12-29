// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { afterEach, describe, expect, test, vi } from "vitest";
const apiFetch = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock("../../api.js", () => ({ apiFetch }));
import {
  AUTHORED_COMMAND_PATH,
  AUTHORED_QUERY_PATH,
  AuthoredError,
  classifyAuthoredFailure,
  commandAuthored,
  getAuthored,
  historyAuthored,
  isAuthoredPage,
  AUTHORED_LIST_MAX_REQUESTS,
  listAuthored,
  probeAuthored,
  // @ts-expect-error — portal is plain JS without sibling declarations.
} from "./api.js";

const page = {
  id: "auth_fictional_1",
  namespace: "household",
  slug: "quiet-hours",
  title: "Quiet hours",
  markdown: "No calls after nine.",
  revision: 2,
  archived: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => apiFetch.mockReset());

describe("authored client requests", () => {
  test("queries post the contract bodies to the versioned query route", async () => {
    apiFetch.mockResolvedValueOnce(json({ pages: [page, { broken: true }] }));
    expect(await listAuthored()).toEqual([page]);
    expect(apiFetch).toHaveBeenLastCalledWith(AUTHORED_QUERY_PATH, { method: "POST", body: JSON.stringify({ op: "list" }) });

    apiFetch.mockResolvedValueOnce(json({ pages: [] }));
    await listAuthored({ namespace: "household" });
    expect(apiFetch).toHaveBeenLastCalledWith(AUTHORED_QUERY_PATH, {
      method: "POST",
      body: JSON.stringify({ op: "list", namespace: "household" }),
    });

    apiFetch.mockResolvedValueOnce(json({ page }));
    expect(await getAuthored(page.id)).toEqual(page);
    expect(apiFetch).toHaveBeenLastCalledWith(AUTHORED_QUERY_PATH, { method: "POST", body: JSON.stringify({ op: "get", id: page.id }) });

    apiFetch.mockResolvedValueOnce(json({ pages: [page, { ...page, revision: 1 }] }));
    expect((await historyAuthored(page.id)).map((p: { revision: number }) => p.revision)).toEqual([2, 1]);
    expect(apiFetch).toHaveBeenLastCalledWith(AUTHORED_QUERY_PATH, { method: "POST", body: JSON.stringify({ op: "history", id: page.id }) });
    expect(AUTHORED_QUERY_PATH).toBe("/api/authored/v1/query");
  });

  test("a list follows nextCursor past 1000 records, keeping filters and dropping repeats", async () => {
    const make = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...page, id: `auth_${from + i}`, slug: `r-${from + i}` }));
    apiFetch
      .mockResolvedValueOnce(json({ pages: make(0, 1000), nextCursor: "household/r-999" }))
      .mockResolvedValueOnce(json({ pages: [...make(999, 1), ...make(1000, 1000)], nextCursor: "household/r-1999" }))
      .mockResolvedValueOnce(json({ pages: make(2000, 600) }));
    const listed = await listAuthored({ kind: "journal" });
    expect(listed).toHaveLength(2600);
    expect(new Set(listed.map((p: { id: string }) => p.id)).size).toBe(2600);
    expect(apiFetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { op: "list", kind: "journal" },
      { op: "list", kind: "journal", after: "household/r-999" },
      { op: "list", kind: "journal", after: "household/r-1999" },
    ]);
  });

  test("a list fails instead of looping on a repeated, empty or endless cursor", async () => {
    apiFetch
      .mockResolvedValueOnce(json({ pages: [page], nextCursor: "a/b" }))
      .mockResolvedValueOnce(json({ pages: [page], nextCursor: "a/b" }));
    await expect(listAuthored()).rejects.toMatchObject({ kind: "unexpected" });
    expect(apiFetch).toHaveBeenCalledTimes(2);

    apiFetch.mockReset();
    apiFetch.mockResolvedValueOnce(json({ pages: [], nextCursor: "a/b" }));
    await expect(listAuthored()).rejects.toMatchObject({ kind: "unexpected" });

    apiFetch.mockReset();
    let n = 0;
    apiFetch.mockImplementation(async () => json({ pages: [{ ...page, id: `p${n}` }], nextCursor: `a/c-${n++}` }));
    await expect(listAuthored()).rejects.toMatchObject({ kind: "unexpected" });
    expect(apiFetch).toHaveBeenCalledTimes(AUTHORED_LIST_MAX_REQUESTS);
  });

  test("commands post the caller's requestId and report replays", async () => {
    const command = { op: "patch", requestId: "1b4e28ba-2fa1-41d2-883f-0016d3cca427", id: page.id, expectedRevision: 2, title: "Quieter hours" };
    apiFetch.mockResolvedValueOnce(json({ page: { ...page, revision: 3 }, replayed: true }));
    expect(await commandAuthored(command)).toEqual({ page: { ...page, revision: 3 }, replayed: true });
    expect(apiFetch).toHaveBeenLastCalledWith(AUTHORED_COMMAND_PATH, { method: "POST", body: JSON.stringify(command) });
    expect(AUTHORED_COMMAND_PATH).toBe("/api/authored/v1/command");

    apiFetch.mockResolvedValueOnce(json({ page }));
    expect((await commandAuthored(command)).replayed).toBe(false);
  });

  test("a malformed success is unexpected, not a page", async () => {
    apiFetch.mockResolvedValueOnce(json({ page: { id: "x" } }));
    await expect(getAuthored("x")).rejects.toMatchObject({ kind: "unexpected" });
    apiFetch.mockResolvedValueOnce(new Response("<html>", { status: 200 }));
    await expect(listAuthored()).rejects.toMatchObject({ kind: "unexpected" });
    expect(isAuthoredPage({ ...page, revision: 1.5 })).toBe(false);
  });
});

describe("authored failures", () => {
  test("the public code wins whether it arrives as code or inside the message", async () => {
    apiFetch.mockResolvedValueOnce(json({ code: "AUTHORED_CONFLICT", error: "stale" }, 409));
    await expect(commandAuthored({ op: "patch" })).rejects.toMatchObject({ kind: "conflict", status: 409, code: "AUTHORED_CONFLICT" });
    apiFetch.mockResolvedValueOnce(json({ error: "AUTHORED_INVALID: slug is malformed" }, 400));
    await expect(commandAuthored({ op: "create" })).rejects.toMatchObject({ kind: "invalid", code: "AUTHORED_INVALID" });
    apiFetch.mockResolvedValueOnce(json({ message: "AUTHORED_FORBIDDEN" }, 500));
    await expect(getAuthored("x")).rejects.toMatchObject({ kind: "forbidden" });
  });

  test("status decides without a code, and an unmounted route is unavailable", () => {
    expect(classifyAuthoredFailure(404, { error: "AUTHORED_NOT_FOUND" }).kind).toBe("notFound");
    expect(classifyAuthoredFailure(404, null).kind).toBe("unavailable");
    expect(classifyAuthoredFailure(404, { error: "nope" }).kind).toBe("notFound");
    expect(classifyAuthoredFailure(403, null).kind).toBe("forbidden");
    expect(classifyAuthoredFailure(503, null).kind).toBe("server");
    expect(classifyAuthoredFailure(418, null).kind).toBe("unexpected");
  });

  test("only transport and server failures are retryable", async () => {
    apiFetch.mockRejectedValueOnce(new TypeError("offline"));
    const error = await commandAuthored({ op: "patch" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthoredError);
    expect(error).toMatchObject({ kind: "network", retryable: true });
    expect(new AuthoredError("server").retryable).toBe(true);
    expect(new AuthoredError("conflict").retryable).toBe(false);

    const abort = new DOMException("aborted", "AbortError");
    apiFetch.mockRejectedValueOnce(abort);
    await expect(listAuthored()).rejects.toBe(abort);
  });
});

describe("authored discovery", () => {
  test("only a 200 capabilities response shows the editor", async () => {
    apiFetch.mockResolvedValueOnce(json({ capabilities: { version: 1 } }));
    expect(await probeAuthored()).toBe(true);
    expect(apiFetch).toHaveBeenLastCalledWith(AUTHORED_QUERY_PATH, { method: "POST", body: JSON.stringify({ op: "capabilities" }) });
    apiFetch.mockResolvedValueOnce(json({ pages: [] }));
    expect(await probeAuthored()).toBe(false);
    apiFetch.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
    expect(await probeAuthored()).toBe(false);
    apiFetch.mockResolvedValueOnce(json({ code: "AUTHORED_FORBIDDEN" }, 403));
    expect(await probeAuthored()).toBe(false);
    apiFetch.mockResolvedValueOnce(json({ ok: true }));
    expect(await probeAuthored()).toBe(false);
    apiFetch.mockRejectedValueOnce(new TypeError("offline"));
    expect(await probeAuthored()).toBe(false);
  });
});
