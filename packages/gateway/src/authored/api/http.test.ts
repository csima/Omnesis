// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PORTAL_CSRF_HEADER } from "../../http/cookies.js";
import { errorResponse, HttpError } from "../../http/errors.js";
import { strictRoute } from "../../http/scope.js";
import { mountAuthoredRoutes } from "./http.js";
import { AuthoredError } from "../domain/errors.js";
import { TestAuthoredStore } from "./test-utils.js";
import type { AppEnv } from "../../http/routes/types.js";
import type { Scope, TokenId } from "@omnesis/types";

const CSRF = "a".repeat(64);
const REQUEST_ID = "6f9619ff-8b86-4011-b42d-00c04fc964ff";

let store: TestAuthoredStore;
let app: Hono<AppEnv>;

beforeEach(() => {
  store = new TestAuthoredStore();
  app = strictRoute(new Hono<AppEnv>());
  app.onError((error, c) => {
    if (error instanceof HttpError) return errorResponse(c, error);
    return c.json({ error: "Internal error." }, 500);
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "authored-http-test");
    const cookie = c.req.header("Cookie");
    const bearer = c.req.header("Authorization");
    if (cookie === "portal=owner") {
      c.set("auth", {
        authMethod: "portal-session",
        deviceId: null,
        credentialDeviceId: null,
        tokenId: "portal-id" as TokenId,
        scopes: ["admin"] as Scope[],
        csrfToken: CSRF,
      });
    } else if (cookie === "portal=reader") {
      c.set("auth", {
        authMethod: "portal-session",
        deviceId: null,
        credentialDeviceId: null,
        tokenId: "portal-reader" as TokenId,
        scopes: ["read"] as Scope[],
        csrfToken: CSRF,
      });
    } else if (bearer === "Bearer admin-token") {
      c.set("auth", {
        authMethod: "bearer",
        deviceId: null,
        tokenId: "admin-token-id" as TokenId,
        scopes: ["admin"] as Scope[],
      });
    }
    return next();
  });
  mountAuthoredRoutes(app, { store });
});

afterEach(() => {
  store.close();
});

function post(
  path: "query" | "command",
  body: unknown,
  headers: Record<string, string> = { Cookie: "portal=owner", [PORTAL_CSRF_HEADER]: CSRF },
): Promise<Response> {
  return Promise.resolve(
    app.request(`https://omnesis.test/api/authored/v1/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

const create = {
  op: "create",
  requestId: REQUEST_ID,
  namespace: "research",
  slug: "field-notes",
  title: "Field notes",
  markdown: "# Field notes\n\nSynthetic.",
};

describe("owner authored routes: who may call", () => {
  it("serves the owner's portal session with its CSRF token", async () => {
    const response = await post("command", create);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { page: Record<string, unknown>; replayed: boolean };
    expect(body).toEqual({
      page: expect.objectContaining({
        namespace: "research",
        slug: "field-notes",
        title: "Field notes",
        revision: 1,
        archived: false,
      }),
      replayed: false,
    });
    expect(store.writes[0]!.actor).toEqual({
      id: "owner",
      owner: true,
      namespaces: [],
      write: true,
    });
  });

  it.each([
    ["no CSRF token", { Cookie: "portal=owner" }, 403],
    ["a wrong CSRF token", { Cookie: "portal=owner", [PORTAL_CSRF_HEADER]: "b".repeat(64) }, 403],
    [
      "a portal session without admin",
      { Cookie: "portal=reader", [PORTAL_CSRF_HEADER]: CSRF },
      403,
    ],
    ["an admin bearer token", { Authorization: "Bearer admin-token" }, 403],
    ["no credentials", {}, 401],
  ])("refuses %s", async (_label, headers, status) => {
    for (const path of ["query", "command"] as const) {
      const response = await post(path, path === "query" ? { op: "list" } : create, headers);
      expect(response.status).toBe(status);
    }
    expect(store.reads).toEqual([]);
    expect(store.writes).toEqual([]);
  });

  it.each([
    ["no CSRF token", { Cookie: "portal=owner" }, 403],
    [
      "a portal session without admin",
      { Cookie: "portal=reader", [PORTAL_CSRF_HEADER]: CSRF },
      403,
    ],
    ["an admin bearer token", { Authorization: "Bearer admin-token" }, 403],
    ["no credentials", {}, 401],
  ])("refuses the capability probe to %s", async (_label, headers, status) => {
    const response = await post("query", { op: "capabilities" }, headers);
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain("historyAuthorship");
  });

  it("never lets the body choose the actor", async () => {
    const response = await post("command", {
      ...create,
      actor: { id: "someone", owner: false, namespaces: ["research"], write: true },
    });
    expect(response.status).toBe(400);
    expect(store.writes).toEqual([]);
  });
});

describe("owner authored routes: requests and results", () => {
  it("answers each query in the contract's shape", async () => {
    const page = store.seed("research", "alpha");
    store.seed("drafts", "beta");
    const got = await post("query", { op: "get", id: page.id });
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual({ page });
    const listed = (await (await post("query", { op: "list" })).json()) as { pages: unknown[] };
    expect(listed.pages).toHaveLength(2);
    const filtered = (await (await post("query", { op: "list", namespace: "drafts" })).json()) as {
      pages: Array<{ namespace: string }>;
    };
    expect(filtered.pages.map((p) => p.namespace)).toEqual(["drafts"]);
    const history = await post("query", { op: "history", id: page.id });
    // The owner's history also says who saved each revision.
    expect(await history.json()).toEqual({ pages: [{ ...page, actorId: "owner" }] });
  });

  it("answers the capability probe without reading the store or returning any page", async () => {
    store.seed("research", "alpha", "Fictional private title");
    const response = await post("query", { op: "capabilities" });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      capabilities: {
        version: 1,
        query: ["get", "history", "list"],
        command: ["create", "patch", "archive", "restore", "revert"],
        historyAuthorship: true,
        limits: { title: 200, markdown: 65_536, reason: 500 },
      },
    });
    expect(text).not.toContain("Fictional private title");
    expect(text).not.toContain("Synthetic body");
    expect(store.reads).toEqual([]);
  });

  it("refuses a capability probe that carries anything else", async () => {
    const response = await post("query", { op: "capabilities", namespace: "research" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "AUTHORED_INVALID" });
    expect(store.reads).toEqual([]);
  });

  it("passes the owner's history authorship through as the store returns it", async () => {
    const page = store.seed("research", "alpha");
    const revision = { ...page, actorId: "owner", reason: "Synthetic <b>reason</b>" };
    const authored = {
      read: () => ({ pages: [revision] }),
      write: () => Promise.reject(new Error("unused")),
    };
    const routes = strictRoute(new Hono<AppEnv>());
    routes.use("*", async (c, next) => {
      c.set("auth", {
        authMethod: "portal-session",
        deviceId: null,
        credentialDeviceId: null,
        tokenId: "portal-id" as TokenId,
        scopes: ["admin"] as Scope[],
        csrfToken: CSRF,
      });
      return next();
    });
    mountAuthoredRoutes(routes, { store: authored });
    const response = await routes.request("https://omnesis.test/api/authored/v1/query", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: "portal=owner",
        [PORTAL_CSRF_HEADER]: CSRF,
      },
      body: JSON.stringify({ op: "history", id: page.id }),
    });
    expect(await response.json()).toEqual({ pages: [revision] });
  });

  it("bounds a reason at the store's 500 characters", async () => {
    expect((await post("command", { ...create, reason: "r".repeat(501) })).status).toBe(400);
    expect((await post("command", { ...create, reason: "r".repeat(500) })).status).toBe(200);
    expect(store.writes).toHaveLength(1);
  });

  it("runs every command and reports a replay", async () => {
    const created = (await (await post("command", create)).json()) as {
      page: { id: string; revision: number };
    };
    const id = created.page.id;
    const commands = [
      { op: "patch", requestId: uuid(2), id, expectedRevision: 1, title: "Renamed" },
      { op: "archive", requestId: uuid(3), id, expectedRevision: 2 },
      { op: "restore", requestId: uuid(4), id, expectedRevision: 3 },
      {
        op: "revert",
        requestId: uuid(5),
        id,
        expectedRevision: 4,
        targetRevision: 1,
        reason: "Synthetic rollback",
      },
    ];
    for (const [index, command] of commands.entries()) {
      const response = await post("command", command);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { page: { revision: number }; replayed: boolean };
      expect(body.page.revision).toBe(index + 2);
      expect(body.replayed).toBe(false);
    }
    expect(store.head(id)).toMatchObject({ title: "Field notes", revision: 5 });
    const replay = (await (await post("command", create)).json()) as { replayed: boolean };
    expect(replay.replayed).toBe(true);
  });

  it.each([
    ["not JSON", "{", "AUTHORED_INVALID"],
    ["an unknown op", { op: "delete", requestId: REQUEST_ID, id: "page-1" }, "AUTHORED_INVALID"],
    ["a requestId that is not a UUID", { ...create, requestId: "abc" }, "AUTHORED_INVALID"],
    ["an uppercase slug", { ...create, slug: "Field-Notes" }, "AUTHORED_INVALID"],
    ["a slug starting with a hyphen", { ...create, slug: "-notes" }, "AUTHORED_INVALID"],
    ["an 81-character namespace", { ...create, namespace: "n".repeat(81) }, "AUTHORED_INVALID"],
    ["an empty title", { ...create, title: "" }, "AUTHORED_INVALID"],
    ["a 201-character title", { ...create, title: "t".repeat(201) }, "AUTHORED_INVALID"],
    ["an empty body", { ...create, markdown: "" }, "AUTHORED_INVALID"],
    ["a 65 537-character body", { ...create, markdown: "m".repeat(65_537) }, "AUTHORED_INVALID"],
    ["an id on create", { ...create, id: "page-1" }, "AUTHORED_INVALID"],
    [
      "a namespace on patch",
      {
        op: "patch",
        requestId: REQUEST_ID,
        id: "p",
        expectedRevision: 1,
        namespace: "x",
        title: "T",
      },
      "AUTHORED_INVALID",
    ],
    [
      "a patch that changes nothing",
      { op: "patch", requestId: REQUEST_ID, id: "p", expectedRevision: 1 },
      "AUTHORED_INVALID",
    ],
    [
      "a patch without expectedRevision",
      { op: "patch", requestId: REQUEST_ID, id: "p", title: "T" },
      "AUTHORED_INVALID",
    ],
    [
      "a revert without targetRevision",
      { op: "revert", requestId: REQUEST_ID, id: "p", expectedRevision: 2 },
      "AUTHORED_INVALID",
    ],
    [
      "an archive without expectedRevision",
      { op: "archive", requestId: REQUEST_ID, id: "p" },
      "AUTHORED_INVALID",
    ],
    [
      "a restore without expectedRevision",
      { op: "restore", requestId: REQUEST_ID, id: "p" },
      "AUTHORED_INVALID",
    ],
    [
      "a reason longer than the store keeps",
      {
        op: "archive",
        requestId: REQUEST_ID,
        id: "p",
        expectedRevision: 1,
        reason: "r".repeat(501),
      },
      "AUTHORED_INVALID",
    ],
    [
      "a zero revision",
      { op: "archive", requestId: REQUEST_ID, id: "p", expectedRevision: 0 },
      "AUTHORED_INVALID",
    ],
  ])("refuses %s with 400 before the store", async (_label, body, code) => {
    const response = await post("command", body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code });
    expect(store.writes).toEqual([]);
  });

  it("bounds lengths as the store does, so the store never sees a longer value", async () => {
    // The store measures JavaScript string length: an astral character is two.
    const response = await post("command", { ...create, title: "😀".repeat(100) });
    expect(response.status).toBe(200);
    const tooLong = await post("command", {
      ...create,
      requestId: uuid(9),
      slug: "other",
      title: `${"😀".repeat(100)}t`,
    });
    expect(tooLong.status).toBe(400);
    expect(store.writes).toHaveLength(1);
  });

  it("refuses a body that is not JSON by type", async () => {
    const response = await post(
      "query",
      { op: "list" },
      {
        Cookie: "portal=owner",
        [PORTAL_CSRF_HEADER]: CSRF,
        "Content-Type": "text/plain",
      },
    );
    expect(response.status).toBe(415);
  });

  it("refuses an oversized body with 413", async () => {
    const response = await post("command", { ...create, markdown: "m".repeat(1024 * 1024 + 1) });
    expect(response.status).toBe(413);
  });
});

describe("owner authored routes: store errors", () => {
  it.each([
    ["as the store throws them", false],
    ["as the writer worker hands them back", true],
  ])("maps the store's codes to their statuses, %s", async (_label, workerShaped) => {
    store.workerShaped = workerShaped;
    const page = store.seed("research", "alpha");
    // Stale revision.
    let response = await post("command", {
      op: "patch",
      requestId: uuid(1),
      id: page.id,
      expectedRevision: 7,
      title: "Stale",
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "AUTHORED_CONFLICT" });
    // Missing page.
    response = await post("query", { op: "get", id: "page-missing" });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "AUTHORED_NOT_FOUND" });
    // Slug taken.
    response = await post("command", { ...create, requestId: uuid(2), slug: "alpha" });
    expect(response.status).toBe(409);
    // Revert to a revision that does not exist: the store's own validation.
    response = await post("command", {
      op: "revert",
      requestId: uuid(3),
      id: page.id,
      expectedRevision: 1,
      targetRevision: 9,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "AUTHORED_INVALID" });
    // A store refusal.
    store.failNext = new AuthoredError("AUTHORED_FORBIDDEN", "refused");
    response = await post("query", { op: "list" });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "AUTHORED_FORBIDDEN" });
  });

  it("leaves any other failure to the gateway, without its message", async () => {
    store.failNext = new Error("SQLITE_BUSY: database is locked at /private/path");
    const response = await post("query", { op: "list" });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("/private/path");
  });
});

function uuid(n: number): string {
  return `6f9619ff-8b86-4011-b42d-${String(n).padStart(12, "0")}`;
}
