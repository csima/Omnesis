// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The authored tools end to end over `/mcp`: a real MCP client against the
 * gateway's Streamable HTTP route, with the authored registrar mounted the
 * way server.ts mounts it, an in-memory store with the contract's semantics,
 * and grants a test changes between and during calls.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_AGENT_APP_APPROVALS } from "../../access/agent-app-approvals.js";
import { AccessAuthorityChangedError } from "../../access/service.js";
import {
  createAccessLevel,
  defaultAuthorizationScope,
  revokeAccessGrant,
} from "../../access/store.js";
import { authorizeInteractiveAccess } from "../../access/test-utils.js";
import { runSchemaSetup } from "../../data/schema.js";
import { errorResponse, HttpError } from "../../http/errors.js";
import { mountMcpStreamableRoutes } from "../../http/routes/mcp-streamable.js";
import { strictRoute } from "../../http/scope.js";
import { fixedPublicAddress } from "../../public-address.js";
import {
  AUTHORED_GRANTS_FILE,
  AuthoredGrantsFile,
  type AuthoredGrant,
  type AuthoredGrantSource,
} from "../access/grants.js";
import { authoredMcpRegistrar, type AuthoredMcpDeps } from "./mcp.js";
import { authoredFailure, FakeAuthoredStore, MutableGrants } from "./test-utils.js";
import { createAuthoredApi } from "./index.js";
import type { HostCallAuthority } from "../../access/host-call-authority.js";
import type { AccessGrantCapability, McpToolInvocationAuditInput } from "../../access/types.js";
import type { Db } from "../../data/types.js";
import type { McpStreamableRoutesDeps } from "../../http/routes/mcp-streamable.js";
import type { AppEnv, PrincipalOAuthAuthContext } from "../../http/routes/types.js";
import type { OmnesisNotesRuntime } from "../../sources/omnesis-notes/index.js";
import type { Scope } from "@omnesis/types";

const ISSUER = "https://host.example.com";
const PERSON = "maya.reeves@example.com";

function rule(capability: "direct" | "notes"): AccessGrantCapability {
  return {
    capability,
    sourceMode: "all",
    sourceIds: [],
    releaseMode: null,
    policyFamilyId: null,
    policyRevision: null,
    watches: "off",
    agentAppApprovals: { ...DEFAULT_AGENT_APP_APPROVALS },
    privacyPolicy: null,
  };
}

function principal(
  token: string,
  capabilities: AccessGrantCapability[],
): PrincipalOAuthAuthContext {
  return {
    authMethod: "principal-oauth",
    deviceId: null,
    tokenId: null,
    scopes: ["omnesis:access" as Scope],
    accessTokenId: `${token}-access`,
    principalId: `${token}-principal`,
    principalName: `${token} principal`,
    grantId: `${token}-grant`,
    grantRevision: 1,
    credentialId: `${token}-credential`,
    oauthClientId: `${token}-client`,
    executionDeviceId: null,
    capabilities,
    expiresAt: Date.now() + 60_000,
  };
}

const principals: Record<string, PrincipalOAuthAuthContext> = {
  conn: principal("conn", [rule("direct")]),
  notes: principal("notes", [rule("notes")]),
  bound: principal("bound", [rule("direct")]),
};

const CONN = "conn-principal";
const BOUND = "bound-principal";

function grant(partial: Partial<AuthoredGrant> & Pick<AuthoredGrant, "id">): AuthoredGrant {
  return {
    principalId: CONN,
    namespaces: ["research"],
    operations: ["get", "list", "history", "create", "patch"],
    revoked: false,
    ...partial,
  };
}

function agent(id: string) {
  return { issuer: ISSUER, person: PERSON, agent: id };
}

function hostAuthorized(
  agentId: string,
  delegators: string[] = [],
  capabilities: AccessGrantCapability[] = [rule("direct")],
): HostCallAuthority {
  return {
    kind: "authorized",
    caller: {
      issuer: ISSUER,
      person: PERSON,
      agent: agentId,
      delegators,
      task: "task-fictional",
      jti: "jti-fictional",
      expiresAt: Date.now() + 60_000,
    },
    capabilities,
    audit: { agent: agentId, delegators, task: "task-fictional", grants: [] },
  };
}

const closeables: Array<{ close(): Promise<void> | void }> = [];

afterEach(async () => {
  await Promise.allSettled(closeables.splice(0).map(async (each) => each.close()));
});

interface FixtureOptions {
  grants?: AuthoredGrantSource;
  host?: () => HostCallAuthority;
  connectionAuthorityHolds?: AuthoredMcpDeps["connectionAuthorityHolds"];
  recordMcpToolInvocation?: (input: McpToolInvocationAuditInput) => Promise<void>;
  registrar?: McpStreamableRoutesDeps["toolRegistrars"];
}

function fixture(options: FixtureOptions = {}) {
  const store = new FakeAuthoredStore();
  const grants = options.grants ?? new MutableGrants();
  const connectionAuthorityHolds = vi.fn(options.connectionAuthorityHolds ?? (() => true));
  const recordMcpToolInvocation = vi.fn(options.recordMcpToolInvocation ?? (async () => {}));
  const app = strictRoute(new Hono<AppEnv>());
  app.onError((error, c) => {
    if (error instanceof HttpError) return errorResponse(c, error);
    throw error;
  });
  app.use("*", async (c, next) => {
    c.set("requestId", "authored-mcp-test");
    const token = c.req.header("Authorization")?.replace(/^Bearer /, "");
    const auth = token ? principals[token] : undefined;
    if (auth) c.set("auth", auth);
    return next();
  });
  const runtime = mountMcpStreamableRoutes(app, {
    notesRuntime: () => ({ capture: async () => ({}) }) as unknown as OmnesisNotesRuntime,
    publicAddress: fixedPublicAddress("https://omnesis.test"),
    recordMcpToolInvocation,
    hostCalls: {
      authorize: async ({ connectionId }) =>
        connectionId === BOUND && options.host ? options.host() : { kind: "unbound" },
    },
    toolRegistrars: options.registrar ?? [
      authoredMcpRegistrar({ store, grants, connectionAuthorityHolds }),
    ],
  });
  closeables.push(runtime);
  return { app, store, grants, connectionAuthorityHolds, recordMcpToolInvocation };
}

async function connect(app: Hono<AppEnv>, token: string) {
  const transport = new StreamableHTTPClientTransport(new URL("https://omnesis.test/mcp"), {
    authProvider: { token: async () => token },
    onInsufficientScope: "throw",
    fetch: async (input, init) => app.fetch(new Request(input, init)),
  });
  const client = new Client(
    { name: "authored-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } }, defaultCacheTtlMs: 0 },
  );
  await client.connect(transport);
  closeables.push(client, transport);
  return client;
}

async function authoredTools(client: Client): Promise<string[]> {
  return (await client.listTools()).tools
    .map((tool) => tool.name)
    .filter((name) => name.startsWith("authored_"))
    .sort();
}

interface ToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function code(result: ToolResult): unknown {
  return result.isError ? result.structuredContent?.["code"] : "ok";
}

let requestCounter = 0;
function requestId(): string {
  requestCounter += 1;
  return `7d444840-9dc0-41d1-b245-${String(requestCounter).padStart(12, "0")}`;
}

function createArgs(namespace = "research", slug = "field-notes") {
  return {
    requestId: requestId(),
    namespace,
    slug,
    title: "Field notes",
    markdown: "# Field notes\n\nSynthetic.",
  };
}

describe("authored MCP tools: discovery", () => {
  it("offers no authored tool without a grants file", async () => {
    const { app } = fixture({ grants: { load: () => ({ ok: false, reason: "missing" }) } });
    expect(await authoredTools(await connect(app, "conn"))).toEqual([]);
  });

  it("offers no authored tool to a connection the grants do not name", async () => {
    const { app } = fixture({
      grants: new MutableGrants([grant({ id: "g", principalId: "other" })]),
    });
    expect(await authoredTools(await connect(app, "conn"))).toEqual([]);
  });

  it("offers no authored tool without Direct, whatever the grants say", async () => {
    const { app } = fixture({
      grants: new MutableGrants([grant({ id: "g", principalId: "notes-principal" })]),
    });
    const client = await connect(app, "notes");
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    expect(await authoredTools(client)).toEqual([]);
  });

  it("offers a verified agent nothing when the host's intersection took Direct away", async () => {
    const { app } = fixture({
      grants: new MutableGrants([
        grant({ id: "conn", principalId: BOUND }),
        grant({ id: "agent", principalId: BOUND, agent: agent("instance:agent-one") }),
      ]),
      host: () => hostAuthorized("instance:agent-one", [], [rule("notes")]),
    });
    expect(await authoredTools(await connect(app, "bound"))).toEqual([]);
  });

  it("offers exactly the granted operations, read tools marked read-only", async () => {
    const { app } = fixture({
      grants: new MutableGrants([grant({ id: "g", operations: ["get", "list", "create"] })]),
    });
    const client = await connect(app, "conn");
    const tools = (await client.listTools()).tools.filter((t) => t.name.startsWith("authored_"));
    expect(tools.map((t) => t.name).sort()).toEqual([
      "authored_create",
      "authored_get",
      "authored_list",
    ]);
    expect(tools.find((t) => t.name === "authored_get")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "authored_create")?.annotations?.readOnlyHint).toBe(false);
  });

  it("lets an unidentified call through a bound connection list tools but run none", async () => {
    const { app, store, recordMcpToolInvocation } = fixture({
      grants: new MutableGrants([
        grant({ id: "conn", principalId: BOUND, operations: ["get", "list", "create"] }),
        grant({
          id: "agent",
          principalId: BOUND,
          agent: agent("instance:agent-one"),
          operations: ["get"],
        }),
      ]),
      host: () => ({ kind: "unidentified" }),
    });
    const client = await connect(app, "bound");
    expect(await authoredTools(client)).toEqual(["authored_get"]);
    const result = await call(client, "authored_get", { id: "page-1" });
    expect(code(result)).toBe("HOST_IDENTITY_REQUIRED");
    expect(store.reads).toEqual([]);
    expect(recordMcpToolInvocation).toHaveBeenCalledWith(
      expect.objectContaining({ capability: "direct", tool: "authored_get", outcome: "refused" }),
    );
  });
});

describe("authored MCP tools: an allowed caller", () => {
  it("creates, reads, lists, edits and reads history in its namespace, audited", async () => {
    const { app, store, recordMcpToolInvocation, connectionAuthorityHolds } = fixture({
      grants: new MutableGrants([grant({ id: "g" })]),
    });
    const client = await connect(app, "conn");

    const created = await call(client, "authored_create", createArgs());
    expect(code(created)).toBe("ok");
    const page = (created.structuredContent as { page: { id: string; revision: number } }).page;
    expect(created.structuredContent).toEqual({
      page: expect.objectContaining({ namespace: "research", slug: "field-notes", revision: 1 }),
      replayed: false,
    });
    expect(store.writes[0]!.actor).toEqual({
      id: `mcp:${CONN}`,
      owner: false,
      namespaces: ["research"],
      write: true,
    });
    expect(connectionAuthorityHolds).toHaveBeenCalledWith(
      expect.objectContaining({
        principalId: CONN,
        grantId: "conn-grant",
        accessTokenId: "conn-access",
        capability: "direct",
        tool: "authored_create",
      }),
      expect.any(Number),
    );

    const got = await call(client, "authored_get", { id: page.id });
    expect(got.structuredContent).toMatchObject({
      page: { id: page.id, markdown: expect.any(String) },
    });

    const listed = await call(client, "authored_list", {});
    expect(listed.structuredContent).toEqual({
      pages: [
        {
          id: page.id,
          namespace: "research",
          slug: "field-notes",
          title: "Field notes",
          revision: 1,
          archived: false,
          updatedAt: expect.any(Number),
        },
      ],
    });

    const patched = await call(client, "authored_patch", {
      requestId: requestId(),
      id: page.id,
      expectedRevision: 1,
      markdown: "Revised synthetic body.",
    });
    expect(patched.structuredContent).toMatchObject({ page: { revision: 2 }, replayed: false });

    const history = await call(client, "authored_history", { id: page.id });
    expect(
      (history.structuredContent as { pages: Array<{ revision: number }> }).pages.map(
        (p) => p.revision,
      ),
    ).toEqual([2, 1]);

    const tools = recordMcpToolInvocation.mock.calls.map(([input]) => input);
    expect(tools.map((input) => input.tool)).toEqual([
      "authored_create",
      "authored_get",
      "authored_list",
      "authored_patch",
      "authored_history",
    ]);
    for (const input of tools) {
      expect(input).toMatchObject({
        capability: "direct",
        outcome: "ok",
        requireActiveAuthority: true,
        principalId: CONN,
      });
    }
  });

  it("replays a retried create and reports a stale revision as a conflict, without the store's words", async () => {
    const { app, store } = fixture({ grants: new MutableGrants([grant({ id: "g" })]) });
    store.errorStyle = "worker-message";
    const client = await connect(app, "conn");
    const args = createArgs();
    const first = await call(client, "authored_create", args);
    const again = await call(client, "authored_create", args);
    expect(again.structuredContent).toMatchObject({ replayed: true });
    const id = (first.structuredContent as { page: { id: string } }).page.id;
    const stale = await call(client, "authored_patch", {
      requestId: requestId(),
      id,
      expectedRevision: 9,
      title: "Stale",
    });
    expect(code(stale)).toBe("AUTHORED_CONFLICT");
    expect(JSON.stringify(stale)).not.toContain("revision 9 is stale");
  });

  it("returns a receipt without the body to a caller that may write but not read", async () => {
    const { app } = fixture({
      grants: new MutableGrants([grant({ id: "g", operations: ["create"] })]),
    });
    const client = await connect(app, "conn");
    const created = await call(client, "authored_create", createArgs());
    expect(created.structuredContent).toEqual({
      receipt: { id: expect.any(String), namespace: "research", revision: 1, archived: false },
      replayed: false,
    });
    expect(JSON.stringify(created)).not.toContain("Synthetic.");
  });
});

describe("authored MCP tools: a denied caller", () => {
  it("refuses a write outside its namespaces before the store", async () => {
    const { app, store } = fixture({ grants: new MutableGrants([grant({ id: "g" })]) });
    const client = await connect(app, "conn");
    expect(code(await call(client, "authored_create", createArgs("private")))).toBe(
      "AUTHORED_FORBIDDEN",
    );
    expect(store.writes).toEqual([]);
  });

  it("reports a page outside its namespaces exactly as a missing one", async () => {
    const { app, store } = fixture({ grants: new MutableGrants([grant({ id: "g" })]) });
    const hidden = store.seed("private", "secret-plans");
    const client = await connect(app, "conn");
    const hiddenGet = await call(client, "authored_get", { id: hidden.id });
    const missingGet = await call(client, "authored_get", { id: "page-missing" });
    expect(code(hiddenGet)).toBe("AUTHORED_NOT_FOUND");
    expect(hiddenGet.structuredContent).toEqual(missingGet.structuredContent);
    expect(code(await call(client, "authored_history", { id: hidden.id }))).toBe(
      "AUTHORED_NOT_FOUND",
    );
    expect(
      code(
        await call(client, "authored_patch", {
          requestId: requestId(),
          id: hidden.id,
          expectedRevision: 1,
          title: "Taken over",
        }),
      ),
    ).toBe("AUTHORED_NOT_FOUND");
    expect(store.writes).toEqual([]);
    expect(store.head(hidden.id)?.title).toBe("Fictional secret-plans");
  });

  it("lists only its namespaces and refuses to list another", async () => {
    const { app, store } = fixture({ grants: new MutableGrants([grant({ id: "g" })]) });
    store.seed("research", "alpha");
    store.seed("private", "secret-plans");
    const client = await connect(app, "conn");
    const listed = await call(client, "authored_list", {});
    expect(JSON.stringify(listed)).not.toContain("secret-plans");
    expect(code(await call(client, "authored_list", { namespace: "private" }))).toBe(
      "AUTHORED_FORBIDDEN",
    );
    // The store was asked only for the granted namespace.
    expect(store.reads.every((read) => read.actor.namespaces.join() === "research")).toBe(true);
  });

  it("offers a read-only grant no write tool, and passes the store a read-only actor", async () => {
    const { app, store } = fixture({
      grants: new MutableGrants([grant({ id: "g", operations: ["get", "list"] })]),
    });
    store.seed("research", "alpha");
    const client = await connect(app, "conn");
    expect(await authoredTools(client)).toEqual(["authored_get", "authored_list"]);
    const refused = await client
      .callTool({ name: "authored_create", arguments: createArgs() })
      .then((result) => (result as ToolResult).isError === true)
      .catch(() => true);
    expect(refused).toBe(true);
    await call(client, "authored_list", {});
    expect(store.reads.at(-1)!.actor.write).toBe(false);
    expect(store.writes).toEqual([]);
  });

  it("requires an agent's update to name the revision it read", async () => {
    const { app, store } = fixture({ grants: new MutableGrants([grant({ id: "g" })]) });
    const page = store.seed("research", "alpha");
    const client = await connect(app, "conn");
    const result = await call(client, "authored_patch", {
      requestId: requestId(),
      id: page.id,
      title: "No revision",
    });
    expect(result.isError).toBe(true);
    expect(store.writes).toEqual([]);
  });

  it("never passes a store failure's own words to an agent", async () => {
    const { app, store } = fixture({ grants: new MutableGrants([grant({ id: "g" })]) });
    const client = await connect(app, "conn");
    store.failNext = new Error("SQLITE_CORRUPT at /private/fictional/omnesis.db");
    const result = await call(client, "authored_list", {});
    expect(code(result)).toBe("AUTHORED_UNAVAILABLE");
    expect(JSON.stringify(result)).not.toContain("/private/fictional");
    store.failNext = authoredFailure(
      "AUTHORED_INVALID",
      "title has a forbidden char",
      "worker-code",
    );
    const invalid = await call(client, "authored_create", createArgs());
    expect(code(invalid)).toBe("AUTHORED_INVALID");
    expect(JSON.stringify(invalid)).not.toContain("forbidden char");
  });
});

describe("authored MCP tools: revocation", () => {
  it("refuses a call after its grant is revoked, and stops offering the tools", async () => {
    const grants = new MutableGrants([grant({ id: "g" })]);
    const { app, store } = fixture({ grants });
    const page = store.seed("research", "alpha");
    const client = await connect(app, "conn");
    expect(code(await call(client, "authored_get", { id: page.id }))).toBe("ok");
    grants.revoke("g");
    // Each request builds its tools from the grants as they are now.
    await expect(call(client, "authored_get", { id: page.id })).rejects.toThrow(/not found/);
    expect(await authoredTools(client)).toEqual([]);
    expect(store.reads).toHaveLength(1);
  });

  it("refuses a call whose grant is revoked after its request's tools were built", async () => {
    const grants = new MutableGrants([grant({ id: "g" })]);
    let armed = false;
    let loads = 0;
    const source: AuthoredGrantSource = {
      load: () => {
        if (armed && ++loads === 2) grants.revoke("g");
        return grants.load();
      },
    };
    const { app, store } = fixture({ grants: source });
    const page = store.seed("research", "alpha");
    const client = await connect(app, "conn");
    armed = true;
    expect(code(await call(client, "authored_get", { id: page.id }))).toBe("AUTHORED_FORBIDDEN");
    expect(store.reads).toEqual([]);
  });

  it("applies a revocation written to the owner's grants file at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omnesis-authored-mcp-"));
    closeables.push({ close: () => rmSync(dir, { recursive: true, force: true }) });
    const write = (revoked: boolean) => {
      const path = join(dir, AUTHORED_GRANTS_FILE);
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          grants: [
            {
              id: "g",
              principalId: CONN,
              namespaces: ["research"],
              operations: ["get", "create"],
              revoked,
            },
          ],
        }),
      );
      chmodSync(path, 0o600);
    };
    write(false);
    const { app, store } = fixture({ grants: new AuthoredGrantsFile(dir) });
    const client = await connect(app, "conn");
    expect(code(await call(client, "authored_create", createArgs()))).toBe("ok");
    write(true);
    await expect(call(client, "authored_create", createArgs("research", "second"))).rejects.toThrow(
      /not found/,
    );
    expect(store.writes).toHaveLength(1);
  });

  it("does not write when the grant is revoked during the call", async () => {
    const grants = new MutableGrants([grant({ id: "g" })]);
    const { app, store } = fixture({ grants });
    const page = store.seed("research", "alpha");
    const client = await connect(app, "conn");
    store.onRead = () => grants.revoke("g");
    const result = await call(client, "authored_patch", {
      requestId: requestId(),
      id: page.id,
      expectedRevision: 1,
      title: "Racing",
    });
    expect(code(result)).toBe("AUTHORED_ACCESS_CHANGED");
    expect(store.writes).toEqual([]);
  });

  it("does not write when the connection itself lost its authority", async () => {
    const { app, store } = fixture({
      grants: new MutableGrants([grant({ id: "g" })]),
      connectionAuthorityHolds: () => false,
    });
    const client = await connect(app, "conn");
    expect(code(await call(client, "authored_create", createArgs()))).toBe(
      "AUTHORED_ACCESS_CHANGED",
    );
    expect(store.writes).toEqual([]);
  });

  it("withholds a committed write's result when the grant is revoked as it commits", async () => {
    const grants = new MutableGrants([grant({ id: "g" })]);
    const { app, store } = fixture({ grants });
    const client = await connect(app, "conn");
    store.onWrite = () => grants.revoke("g");
    const result = await call(client, "authored_create", createArgs());
    expect(code(result)).toBe("AUTHORED_ACCESS_CHANGED");
    expect(JSON.stringify(result)).not.toContain("Synthetic.");
    // The write landed; the message tells the agent so.
    expect(store.writes).toHaveLength(1);
    expect(result.structuredContent?.["error"]).toContain("may have been committed");
  });

  it("withholds the result when the access ledger finds the connection's authority gone", async () => {
    const { app, store } = fixture({
      grants: new MutableGrants([grant({ id: "g" })]),
      recordMcpToolInvocation: async (input) => {
        if (input.requireActiveAuthority) throw new AccessAuthorityChangedError();
      },
    });
    store.seed("research", "alpha");
    const client = await connect(app, "conn");
    const result = await call(client, "authored_list", {});
    expect(code(result)).toBe("AUTHORED_ACCESS_CHANGED");
    expect(JSON.stringify(result)).not.toContain("alpha");
  });
});

describe("authored MCP tools: a verified host agent", () => {
  const bindingGrants = (leadOps: AuthoredGrant["operations"]) =>
    new MutableGrants([
      grant({ id: "conn", principalId: BOUND }),
      grant({ id: "worker", principalId: BOUND, agent: agent("instance:worker") }),
      grant({ id: "lead", principalId: BOUND, agent: agent("instance:lead"), operations: leadOps }),
    ]);

  it("needs its own grant on top of the connection's", async () => {
    const { app } = fixture({
      grants: bindingGrants(["get"]),
      host: () => hostAuthorized("instance:other"),
    });
    expect(await authoredTools(await connect(app, "bound"))).toEqual([]);
  });

  it("acts as itself, within its own grant", async () => {
    const { app, store } = fixture({
      grants: bindingGrants(["get"]),
      host: () => hostAuthorized("instance:worker"),
    });
    const client = await connect(app, "bound");
    expect(await authoredTools(client)).toEqual([
      "authored_create",
      "authored_get",
      "authored_history",
      "authored_list",
      "authored_patch",
    ]);
    expect(code(await call(client, "authored_create", createArgs()))).toBe("ok");
    expect(store.writes[0]!.actor.id).toBe(`mcp:${BOUND}:instance:worker:${PERSON}:${ISSUER}`);
  });

  it("narrows a delegated call to what every delegating agent was granted", async () => {
    const { app, store } = fixture({
      grants: bindingGrants(["get"]),
      host: () => hostAuthorized("instance:worker", ["instance:lead"]),
    });
    const page = store.seed("research", "alpha");
    const client = await connect(app, "bound");
    expect(await authoredTools(client)).toEqual(["authored_get"]);
    expect(code(await call(client, "authored_get", { id: page.id }))).toBe("ok");
  });

  it("offers a delegated call nothing when a delegator has no grant", async () => {
    const { app } = fixture({
      grants: bindingGrants(["get"]),
      host: () => hostAuthorized("instance:worker", ["instance:stranger"]),
    });
    expect(await authoredTools(await connect(app, "bound"))).toEqual([]);
  });
});

describe("authored MCP tools: the gateway's own authority check", () => {
  let db: Db;
  let dir: string;

  beforeEach(() => {
    db = new Database(":memory:") as unknown as Db;
    db.pragma("foreign_keys = ON");
    runSchemaSetup(db);
    dir = mkdtempSync(join(tmpdir(), "omnesis-authored-api-"));
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function mounted(principalId: string) {
    const store = new FakeAuthoredStore();
    const grants = new MutableGrants([grant({ id: "g", principalId })]);
    const api = createAuthoredApi({ db, writeGate: {} as never, configDir: dir, store, grants });
    return { store, built: fixture({ registrar: [api.mcp] }) };
  }

  it("refuses a write for a connection the access store does not hold", async () => {
    const { store, built } = mounted(CONN);
    const page = store.seed("research", "alpha");
    const client = await connect(built.app, "conn");
    expect(code(await call(client, "authored_get", { id: page.id }))).toBe("ok");
    expect(code(await call(client, "authored_create", createArgs()))).toBe(
      "AUTHORED_ACCESS_CHANGED",
    );
    expect(store.writes).toEqual([]);
  });

  it("lets a live connection write, and stops it once its access grant is revoked", async () => {
    const level = createAccessLevel(db, {
      name: "Fictional editor",
      rules: [{ capability: "direct", sources: { mode: "all", sourceIds: [] } }],
      actorTokenId: "portal-token",
    });
    if (!level.ok) throw new Error(level.error);
    const access = authorizeInteractiveAccess(db, {
      selection: {
        kind: "new-connection",
        name: "Fictional editor agent",
        level: { kind: "existing", levelId: level.value.id, expectedLevelRevision: 1 },
      },
      resource: "https://omnesis.test/mcp",
      scope: defaultAuthorizationScope(),
    });
    const token = db
      .prepare<[string], { id: string; grant_revision: number }>(
        "SELECT id, grant_revision FROM oauth_access_tokens WHERE credential_id = ?",
      )
      .get(access.credentialId)!;
    principals["live"] = {
      ...principal("live", [rule("direct")]),
      accessTokenId: token.id,
      principalId: access.principalId,
      grantId: access.grantId,
      grantRevision: token.grant_revision,
      credentialId: access.credentialId,
      oauthClientId: access.clientId,
    };
    const { store, built } = mounted(access.principalId);
    const client = await connect(built.app, "live");
    expect(code(await call(client, "authored_create", createArgs()))).toBe("ok");
    revokeAccessGrant(db, access.grantId, "portal-token");
    expect(code(await call(client, "authored_create", createArgs("research", "second")))).toBe(
      "AUTHORED_ACCESS_CHANGED",
    );
    expect(store.writes).toHaveLength(1);
    delete principals["live"];
  });
});
