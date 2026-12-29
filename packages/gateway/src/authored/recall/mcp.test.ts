// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MutableGrants } from "../api/test-utils.js";
import { recallMcpRegistrar } from "./mcp.js";
import { archivePage, recallDb, seedPage } from "./test-utils.js";
import type { Db } from "../../data/types.js";
import type { McpToolRegistrationContext } from "../../http/routes/mcp-streamable.js";

type Handler = (
  args: unknown,
  extra: { mcpReq: { signal: AbortSignal } },
) => Promise<{
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}>;

let db: Db;

beforeEach(() => {
  vi.stubEnv("OMNESIS_AUTHORED", "1");
  vi.stubEnv("OMNESIS_AUTHORED_RECALL", "1");
  db = recallDb();
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
});

function fakeServer() {
  const tools = new Map<string, Handler>();
  return {
    tools,
    server: {
      registerTool: (name: string, _config: unknown, handler: Handler) => {
        tools.set(name, handler);
      },
    },
  };
}

function context(direct = true): McpToolRegistrationContext & { audited: string[] } {
  const audited: string[] = [];
  return {
    audited,
    connection: {
      principalId: "conn-1",
      grantId: "grant-1",
      grantRevision: 1,
      credentialId: "cred-1",
      accessTokenId: "tok-1",
      oauthClientId: "client-1",
    },
    host: { kind: "unbound" },
    direct: direct ? ({} as McpToolRegistrationContext["direct"]) : null,
    auditedDirect: async (
      tool: string,
      _signal: AbortSignal | undefined,
      invoke: (authority: never) => Promise<unknown>,
    ) => {
      audited.push(tool);
      return invoke(undefined as never);
    },
  } as unknown as McpToolRegistrationContext & { audited: string[] };
}

function register(grants: MutableGrants, ctx = context()) {
  const { server, tools } = fakeServer();
  recallMcpRegistrar({ db, grants }).register(server as never, ctx);
  return tools.get("authored_recall");
}

const signal = () => ({ mcpReq: { signal: new AbortController().signal } });

function grant(id: string, namespaces: string[], operations: Array<"list" | "get">) {
  return { id, principalId: "conn-1", namespaces, operations, revoked: false };
}

describe("authored_recall tool", () => {
  it("is listed only with Direct and both list and get in one namespace", () => {
    const both = new MutableGrants([grant("g1", ["team"], ["list", "get"])]);
    expect(register(both, context(false))).toBeUndefined();
    expect(register(new MutableGrants([]))).toBeUndefined();
    // A lone get reads a page by id; it never grants discovery.
    expect(register(new MutableGrants([grant("g1", ["team"], ["get"])]))).toBeUndefined();
    expect(register(new MutableGrants([grant("g1", ["team"], ["list"])]))).toBeUndefined();
    // Both operations, but never in the same namespace.
    expect(
      register(
        new MutableGrants([grant("g1", ["team"], ["list"]), grant("g2", ["memory"], ["get"])]),
      ),
    ).toBeUndefined();
    expect(register(both)).toBeDefined();
    // Two grants that add up to both in one namespace count.
    expect(
      register(
        new MutableGrants([grant("g1", ["team"], ["list"]), grant("g2", ["team"], ["get"])]),
      ),
    ).toBeDefined();
  });

  it("returns only shared, active pages in namespaces the caller may list and get, under audit", async () => {
    seedPage(db, { namespace: "team", slug: "shared-river", title: "River rota" });
    seedPage(db, {
      namespace: "team",
      slug: "owner-river",
      title: "River secret",
      visibility: "owner",
    });
    const gone = seedPage(db, { namespace: "team", slug: "gone-river", title: "River old" });
    archivePage(db, gone, Date.UTC(2026, 11, 21));
    seedPage(db, { namespace: "memory", slug: "fact-river", title: "River fact", kind: "fact" });
    seedPage(db, { namespace: "readonly", slug: "read-river", title: "River by id" });
    seedPage(db, { namespace: "listonly", slug: "list-river", title: "River listed" });
    seedPage(db, { namespace: "elsewhere", slug: "other-river", title: "River elsewhere" });
    const grants = new MutableGrants([
      grant("g1", ["team", "memory"], ["list", "get"]),
      grant("g2", ["readonly"], ["get"]),
      grant("g3", ["listonly"], ["list"]),
    ]);
    const ctx = context();
    const tool = register(grants, ctx)!;
    const result = await tool({ text: "river" }, signal());
    expect(result.isError).toBeUndefined();
    const hits = result.structuredContent.hits as Array<{ slug: string; citable?: unknown }>;
    expect(hits.map((h) => h.slug)).toEqual(["shared-river"]);
    expect(hits[0]).not.toHaveProperty("citable");
    expect(ctx.audited).toEqual(["authored_recall"]);
  });

  it("refuses bad input, and a call once list or get is gone", async () => {
    const grants = new MutableGrants([grant("g1", ["team"], ["list", "get"])]);
    const tool = register(grants)!;
    expect((await tool({ text: "" }, signal())).structuredContent).toMatchObject({
      code: "AUTHORED_INVALID",
    });
    expect((await tool({ text: "river", extra: true }, signal())).structuredContent).toMatchObject({
      code: "AUTHORED_INVALID",
    });
    grants.grants = [grant("g2", ["team"], ["get"])];
    const narrowed = await tool({ text: "river" }, signal());
    expect(narrowed.isError).toBe(true);
    expect(narrowed.structuredContent).toMatchObject({ code: "AUTHORED_FORBIDDEN" });
    grants.grants = [grant("g1", ["team"], ["list", "get"])];
    grants.revoke("g1");
    const refused = await tool({ text: "river" }, signal());
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ code: "AUTHORED_FORBIDDEN" });
  });
});
