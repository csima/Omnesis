// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MutableGrants } from "../api/test-utils.js";
import { recallMcpRegistrar } from "./mcp.js";
import { recallDb, seedPage, setVisibility } from "./test-utils.js";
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

describe("authored_recall tool", () => {
  it("is not listed without Direct or without an authored get grant", () => {
    const grants = new MutableGrants([
      {
        id: "g1",
        principalId: "conn-1",
        namespaces: ["team"],
        operations: ["get"],
        revoked: false,
      },
    ]);
    expect(register(grants, context(false))).toBeUndefined();
    expect(register(new MutableGrants([]))).toBeUndefined();
    expect(
      register(
        new MutableGrants([
          {
            id: "g2",
            principalId: "conn-1",
            namespaces: ["team"],
            operations: ["list"],
            revoked: false,
          },
        ]),
      ),
    ).toBeUndefined();
    expect(register(grants)).toBeDefined();
  });

  it("returns only shared, active pages in namespaces the caller may get, under audit", async () => {
    seedPage(db, { namespace: "team", slug: "shared-river", title: "River rota" });
    const ownerOnly = seedPage(db, {
      namespace: "team",
      slug: "owner-river",
      title: "River secret",
    });
    setVisibility(db, ownerOnly.id, "owner");
    seedPage(db, { namespace: "memory", slug: "fact-river", title: "River fact" });
    seedPage(db, { namespace: "elsewhere", slug: "other-river", title: "River elsewhere" });
    const grants = new MutableGrants([
      {
        id: "g1",
        principalId: "conn-1",
        namespaces: ["team", "memory"],
        operations: ["get"],
        revoked: false,
      },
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

  it("refuses bad input and a grant revoked after listing", async () => {
    const grants = new MutableGrants([
      {
        id: "g1",
        principalId: "conn-1",
        namespaces: ["team"],
        operations: ["get"],
        revoked: false,
      },
    ]);
    const tool = register(grants)!;
    expect((await tool({ text: "" }, signal())).structuredContent).toMatchObject({
      code: "AUTHORED_INVALID",
    });
    expect((await tool({ text: "river", extra: true }, signal())).structuredContent).toMatchObject({
      code: "AUTHORED_INVALID",
    });
    grants.revoke("g1");
    const refused = await tool({ text: "river" }, signal());
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ code: "AUTHORED_FORBIDDEN" });
  });
});
