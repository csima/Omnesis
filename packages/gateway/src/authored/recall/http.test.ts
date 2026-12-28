// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { randomUUID } from "node:crypto";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PORTAL_CSRF_HEADER } from "../../http/cookies.js";
import { errorResponse, HttpError } from "../../http/errors.js";
import { strictRoute } from "../../http/scope.js";
import { directRecallGate } from "./gate.js";
import { mountRecallRoutes } from "./http.js";
import { createRecallService } from "./service.js";
import { insertDoc, recallDb, seedPage } from "./test-utils.js";
import type { AppEnv } from "../../http/routes/types.js";
import type { Db } from "../../data/types.js";
import type { Scope, TokenId } from "@omnesis/types";

const CSRF = "a".repeat(64);
const OWNER_HEADERS = { Cookie: "portal=owner", [PORTAL_CSRF_HEADER]: CSRF };

let db: Db;
let app: Hono<AppEnv>;

beforeEach(() => {
  vi.stubEnv("OMNESIS_AUTHORED", "1");
  vi.stubEnv("OMNESIS_AUTHORED_RECALL", "1");
  db = recallDb();
  app = strictRoute(new Hono<AppEnv>());
  app.onError((error, c) => {
    if (error instanceof HttpError) return errorResponse(c, error);
    return c.json({ error: "Internal error." }, 500);
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "authored-recall-http-test");
    if (c.req.header("Cookie") === "portal=owner") {
      c.set("auth", {
        authMethod: "portal-session",
        deviceId: null,
        credentialDeviceId: null,
        tokenId: "portal-id" as TokenId,
        scopes: ["admin"] as Scope[],
        csrfToken: CSRF,
      });
    } else if (c.req.header("Authorization") === "Bearer admin-token") {
      c.set("auth", {
        authMethod: "bearer",
        deviceId: null,
        tokenId: "admin-token-id" as TokenId,
        scopes: ["admin"] as Scope[],
      });
    }
    return next();
  });
  const service = createRecallService({
    db,
    write: directRecallGate(db).writeRecall,
    documents: { search: () => Promise.resolve([{ documentId: "doc-river" }]) },
    now: () => Date.UTC(2026, 11, 21, 9),
    defaultTimeZone: () => "UTC",
  });
  mountRecallRoutes(app, { service });
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
});

async function post(
  path: "query" | "command",
  body: unknown,
  headers: Record<string, string> = OWNER_HEADERS,
) {
  const response = await app.request(`https://omnesis.test/api/authored/v1/recall/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe("recall routes", () => {
  it("are the owner's alone: no session, no CSRF token or a bearer token is refused", async () => {
    expect((await post("query", { op: "capabilities" }, {})).status).toBe(401);
    expect((await post("query", { op: "capabilities" }, { Cookie: "portal=owner" })).status).toBe(
      403,
    );
    expect(
      (await post("query", { op: "capabilities" }, { Authorization: "Bearer admin-token" })).status,
    ).toBe(403);
    const ok = await post("query", { op: "capabilities" });
    expect(ok.status).toBe(200);
    expect(ok.body.capabilities).toMatchObject({
      version: 1,
      sourcesAvailable: true,
    });
  });

  it("refuse unknown fields and malformed bodies", async () => {
    expect((await post("query", { op: "search", text: "river", extra: 1 })).status).toBe(400);
    expect((await post("query", { op: "search", text: "  " })).status).toBe(400);
    expect((await post("query", "{")).status).toBe(400);
    expect(
      (
        await post("command", {
          op: "settings",
          requestId: randomUUID(),
          daily: true,
          timeZone: "Mars/Base",
        })
      ).status,
    ).toBe(400);
  });

  it("search across scopes, then propose, review and accept a fact", async () => {
    const page = seedPage(db, {
      namespace: "team",
      slug: "river",
      title: "River walk",
      markdown: "The fictional river path.",
    });
    insertDoc(db, { id: "doc-river", title: "River map", content: "A river map." });
    const search = await post("query", { op: "search", text: "river" });
    expect(search.status).toBe(200);
    expect((search.body.hits as unknown[]).length).toBe(2);
    expect(search.body.sources).toEqual({ memory: "ok", journal: "ok", sources: "ok" });

    const proposed = await post("command", {
      op: "propose",
      requestId: randomUUID(),
      kind: "fact",
      title: "The river path is open",
      markdown: "The fictional river path is open.",
      evidence: [
        { source: "authored", pageId: page.id, revision: 1 },
        { source: "document", documentId: "doc-river", contentHash: "hash-doc-river" },
      ],
    });
    expect(proposed.status).toBe(200);
    const id = (proposed.body.proposal as { id: string }).id;

    const listed = await post("query", { op: "proposals", status: "pending" });
    expect((listed.body.proposals as Array<{ id: string }>).map((p) => p.id)).toEqual([id]);

    const accepted = await post("command", { op: "accept", requestId: randomUUID(), id });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      proposal: { status: "accepted" },
      page: { namespace: "memory" },
    });

    // Where the memory came from: the exact proposal, by its id and the page it wrote.
    const pageId = (accepted.body.page as { id: string }).id;
    const exact = await post("query", { op: "proposals", id, pageId, limit: 1 });
    expect(exact.status).toBe(200);
    expect(exact.body).toEqual({
      proposals: [expect.objectContaining({ id, status: "accepted", pageId })],
    });
    expect((await post("query", { op: "proposals", id, pageId: "pg_other" })).body).toEqual({
      proposals: [],
    });

    const again = await post("command", { op: "reject", requestId: randomUUID(), id });
    expect(again).toMatchObject({ status: 409, body: { code: "AUTHORED_CONFLICT" } });
    const missing = await post("command", {
      op: "accept",
      requestId: randomUUID(),
      id: "prop_missing",
    });
    expect(missing).toMatchObject({ status: 404, body: { code: "AUTHORED_NOT_FOUND" } });
  });

  it("keep settings and report the daily status", async () => {
    const set = await post("command", {
      op: "settings",
      requestId: randomUUID(),
      daily: true,
      timeZone: "Europe/Paris",
    });
    expect(set.body).toMatchObject({ settings: { daily: true, timeZone: "Europe/Paris" } });
    expect((await post("query", { op: "settings" })).body).toMatchObject({
      settings: { daily: true },
    });
    const daily = await post("query", { op: "daily" });
    expect(daily.body.daily).toMatchObject({ date: "2026-12-20", status: "empty" });
  });

  it("answer an exact proposal lookup without running the daily recap", async () => {
    await post("command", { op: "settings", requestId: randomUUID(), daily: true });
    const exact = await post("query", { op: "proposals", id: "prop_missing" });
    expect(exact).toMatchObject({ status: 200, body: { proposals: [] } });
    expect(exact.body).not.toHaveProperty("daily");
    expect(db.prepare("SELECT count(*) AS n FROM authored_recall_digests").get()).toEqual({ n: 0 });
    const listed = await post("query", { op: "proposals" });
    expect(listed.body).toHaveProperty("daily");
    expect(db.prepare("SELECT count(*) AS n FROM authored_recall_digests").get()).toEqual({ n: 1 });
    expect((await post("query", { op: "proposals", pageId: "" })).status).toBe(400);
    expect((await post("query", { op: "proposals", id: "x".repeat(129) })).status).toBe(400);
  });

  it("refuse everything when recall is turned off", async () => {
    vi.stubEnv("OMNESIS_AUTHORED_RECALL", "0");
    expect(await post("query", { op: "capabilities" })).toMatchObject({
      status: 403,
      body: { code: "AUTHORED_FORBIDDEN" },
    });
  });
});
