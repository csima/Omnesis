// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The authored tools end to end over `/mcp`: a real MCP client against the
 * gateway's Streamable HTTP route, with the authored registrar mounted the
 * way server.ts mounts it, the real authored store on an in-memory database
 * with the writer's own authority check, and grants a test changes between
 * and during calls.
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
import { AuthoredError } from "../domain/errors.js";
import { applyAuthoredCommand } from "../store/commands.js";
import { directAuthoredGate } from "../store/gate.js";
import { authoredMcpRegistrar } from "./mcp.js";
import { asWorkerFailure, MutableGrants, TestAuthoredStore } from "./test-utils.js";
import { createAuthoredApi } from "./index.js";
import type { AuthoredConnectionAuthority } from "../access/writer.js";
import type { HostCallAuthority } from "../../access/host-call-authority.js";
import type { AccessGrantCapability, McpToolInvocationAuditInput } from "../../access/types.js";
import type { Db } from "../../data/types.js";
import type { WriteGate } from "../../write-gate.js";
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
  /** Whether the writer finds the connection's authority on the access ledger. */
  connectionAuthorityHolds?: (connection: AuthoredConnectionAuthority, now: number) => boolean;
  recordMcpToolInvocation?: (input: McpToolInvocationAuditInput) => Promise<void>;
  registrar?: McpStreamableRoutesDeps["toolRegistrars"];
}

function fixture(options: FixtureOptions = {}) {
  const grants = options.grants ?? new MutableGrants();
  // The writer reads the same grants the gateway does, as both read the file.
  const store = new TestAuthoredStore(grants);
  closeables.push(store);
  const connectionAuthorityHolds = vi.fn(options.connectionAuthorityHolds ?? (() => true));
  store.connectionAuthorityHolds = connectionAuthorityHolds;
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
    toolRegistrars: options.registrar ?? [authoredMcpRegistrar({ store, grants })],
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
    // The write carried the call's authority, and the writer checked it.
    expect(store.writes[0]!.agent).toEqual({
      connection: expect.objectContaining({
        principalId: CONN,
        grantId: "conn-grant",
        grantRevision: 1,
        accessTokenId: "conn-access",
        credentialId: "conn-credential",
        capability: "direct",
      }),
      caller: { kind: "connection", principalId: CONN },
      operation: "create",
    });
    expect(connectionAuthorityHolds).toHaveBeenCalledWith(
      store.writes[0]!.agent!.connection,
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
          kind: "decision",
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

  it("never gives an agent a revision's actor or reason, and offers no capability probe", async () => {
    const { app, store } = fixture({
      grants: new MutableGrants([
        grant({
          id: "g",
          operations: ["get", "list", "history", "create", "patch", "archive", "restore", "revert"],
        }),
      ]),
    });
    const page = store.seed("research", "alpha");
    // A store that wrongly returned owner authorship to an agent.
    const read = store.read.bind(store);
    store.read = (actor, query) => {
      const result = read(actor, query);
      if (!("pages" in result)) return result;
      return {
        pages: result.pages.map((p) => ({
          ...p,
          actorId: "owner",
          reason: "Synthetic owner note",
        })),
      };
    };
    const client = await connect(app, "conn");
    const history = await call(client, "authored_history", { id: page.id });
    expect(code(history)).toBe("ok");
    const text = JSON.stringify(history);
    expect(text).not.toContain("actorId");
    expect(text).not.toContain("Synthetic owner note");
    expect((history.structuredContent as { pages: unknown[] }).pages).toEqual([page]);
    expect((await authoredTools(client)).some((name) => name.includes("capabilit"))).toBe(false);
  });

  it("replays a retried create and reports a stale revision as a conflict, without the store's words", async () => {
    const { app, store } = fixture({ grants: new MutableGrants([grant({ id: "g" })]) });
    store.workerShaped = true;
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
    // Paging is the owner's: the tool takes no cursor and returns none.
    const reads = store.reads.length;
    const paged = await client
      .callTool({ name: "authored_list", arguments: { after: "research/alpha" } })
      .then((result) => (result as ToolResult).isError === true)
      .catch(() => true);
    expect(paged).toBe(true);
    expect(store.reads).toHaveLength(reads);
    expect(Object.keys(listed.structuredContent as object)).toEqual(["pages"]);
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
    store.failNext = asWorkerFailure(
      new AuthoredError("AUTHORED_INVALID", "title has a forbidden char"),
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

  it("refuses in the writer a write whose grant is revoked while it waits", async () => {
    const grants = new MutableGrants([grant({ id: "g" })]);
    const { app, store } = fixture({ grants });
    const page = store.seed("research", "alpha");
    const client = await connect(app, "conn");
    // The gateway's checks passed; the grant goes before the writer runs it.
    store.beforeWrite = () => grants.revoke("g");
    const result = await call(client, "authored_patch", {
      requestId: requestId(),
      id: page.id,
      expectedRevision: 1,
      title: "Queued",
    });
    expect(code(result)).toBe("AUTHORED_ACCESS_CHANGED");
    expect(store.writes).toHaveLength(1);
    expect(store.revisionCount()).toBe(1);
    expect(store.head(page.id)).toMatchObject({ revision: 1, title: "Fictional alpha" });
  });

  it("refuses in the writer a write the grant no longer allows in the page's namespace", async () => {
    const grants = new MutableGrants([grant({ id: "g" })]);
    const { app, store } = fixture({ grants });
    const page = store.seed("research", "alpha");
    const client = await connect(app, "conn");
    store.beforeWrite = () => {
      grants.grants = [grant({ id: "g", namespaces: ["elsewhere"] })];
    };
    const result = await call(client, "authored_patch", {
      requestId: requestId(),
      id: page.id,
      expectedRevision: 1,
      title: "Moved away",
    });
    expect(code(result)).toBe("AUTHORED_ACCESS_CHANGED");
    expect(store.revisionCount()).toBe(1);
  });

  it("does not write when the connection itself lost its authority", async () => {
    const { app, store, connectionAuthorityHolds } = fixture({
      grants: new MutableGrants([grant({ id: "g" })]),
      connectionAuthorityHolds: () => false,
    });
    const client = await connect(app, "conn");
    const result = await call(client, "authored_create", createArgs());
    expect(code(result)).toBe("AUTHORED_ACCESS_CHANGED");
    expect(connectionAuthorityHolds).toHaveBeenCalledTimes(1);
    expect(store.revisionCount()).toBe(0);
    expect(JSON.stringify(result)).not.toContain("no longer holds");
  });

  it("refuses to replay an earlier write once the connection's authority is gone", async () => {
    let holds = true;
    const { app, store } = fixture({
      grants: new MutableGrants([grant({ id: "g" })]),
      connectionAuthorityHolds: () => holds,
    });
    const client = await connect(app, "conn");
    const args = createArgs();
    expect(code(await call(client, "authored_create", args))).toBe("ok");
    holds = false;
    const replay = await call(client, "authored_create", args);
    expect(code(replay)).toBe("AUTHORED_ACCESS_CHANGED");
    expect(JSON.stringify(replay)).not.toContain("Synthetic.");
    expect(store.revisionCount()).toBe(1);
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
    expect(store.revisionCount()).toBe(1);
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

describe("authored MCP tools: the writer's own authority check", () => {
  let db: Db;
  let dir: string;

  beforeEach(() => {
    vi.stubEnv("OMNESIS_AUTHORED", "1");
    db = new Database(":memory:") as unknown as Db;
    db.pragma("foreign_keys = ON");
    runSchemaSetup(db);
    dir = mkdtempSync(join(tmpdir(), "omnesis-authored-api-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The owner's grants file, as the gateway and the writer both read it. */
  function writeGrantsFile(principalId: string, revoked = false) {
    const path = join(dir, AUTHORED_GRANTS_FILE);
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        grants: [
          {
            id: "g",
            principalId,
            namespaces: ["research"],
            operations: ["get", "list", "create", "patch"],
            revoked,
          },
        ],
      }),
    );
    chmodSync(path, 0o600);
  }

  /** Mounted as server.ts mounts it: the reader for reads, the writer's handler for writes. */
  function mounted(principalId: string) {
    writeGrantsFile(principalId);
    const writeGate = directAuthoredGate(db) as unknown as WriteGate;
    const api = createAuthoredApi({ db, writeGate, configDir: dir });
    return fixture({ registrar: [api.mcp] });
  }

  const revisions = () =>
    (db.prepare("SELECT COUNT(*) AS n FROM authored_revisions").get() as { n: number }).n;

  function seed(slug: string) {
    return applyAuthoredCommand(
      db,
      { id: "owner", owner: true, namespaces: [], write: true },
      {
        op: "create",
        requestId: requestId(),
        namespace: "research",
        slug,
        title: `Fictional ${slug}`,
        markdown: "Synthetic body.",
      },
      true,
    ).page;
  }

  function liveConnection(name: string) {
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
    principals[name] = {
      ...principal(name, [rule("direct")]),
      accessTokenId: token.id,
      principalId: access.principalId,
      grantId: access.grantId,
      grantRevision: token.grant_revision,
      credentialId: access.credentialId,
      oauthClientId: access.clientId,
    };
    closeables.push({ close: () => void delete principals[name] });
    return access;
  }

  it("refuses a write for a connection the access store does not hold", async () => {
    const page = seed("alpha");
    const built = mounted(CONN);
    const client = await connect(built.app, "conn");
    expect(code(await call(client, "authored_get", { id: page.id }))).toBe("ok");
    expect(code(await call(client, "authored_create", createArgs()))).toBe(
      "AUTHORED_ACCESS_CHANGED",
    );
    expect(revisions()).toBe(1);
  });

  it("lets a live connection write, and stops it once its access grant is revoked", async () => {
    const access = liveConnection("live");
    const built = mounted(access.principalId);
    const client = await connect(built.app, "live");
    const args = createArgs();
    expect(code(await call(client, "authored_create", args))).toBe("ok");
    revokeAccessGrant(db, access.grantId, "portal-token");
    expect(code(await call(client, "authored_create", createArgs("research", "second")))).toBe(
      "AUTHORED_ACCESS_CHANGED",
    );
    // Nor may it replay the write it made while it held authority.
    expect(code(await call(client, "authored_create", args))).toBe("AUTHORED_ACCESS_CHANGED");
    expect(revisions()).toBe(1);
  });

  it("refuses in the writer a write whose authored grant is revoked in the file while it waits", async () => {
    const access = liveConnection("queued");
    const page = seed("alpha");
    writeGrantsFile(access.principalId);
    const gate = directAuthoredGate(db);
    // The owner revokes between the gateway's checks and the writer's turn.
    const writeGate = {
      writeAuthored: (...args: Parameters<typeof gate.writeAuthored>) => {
        writeGrantsFile(access.principalId, true);
        return gate.writeAuthored(...args);
      },
    } as unknown as WriteGate;
    const api = createAuthoredApi({ db, writeGate, configDir: dir });
    const built = fixture({ registrar: [api.mcp] });
    const client = await connect(built.app, "queued");
    const result = await call(client, "authored_patch", {
      requestId: requestId(),
      id: page.id,
      expectedRevision: 1,
      title: "Queued",
    });
    expect(code(result)).toBe("AUTHORED_ACCESS_CHANGED");
    expect(revisions()).toBe(1);
  });
});

describe("authored MCP tools: typed records and the graph", () => {
  const OWNER_ACTOR = { id: "owner", owner: true, namespaces: [], write: true };
  const MEMORY = ["memory", "journal"];

  function ownerWrite(store: TestAuthoredStore, command: Record<string, unknown>) {
    return applyAuthoredCommand(
      store.db,
      OWNER_ACTOR,
      { requestId: crypto.randomUUID(), ...command } as Parameters<typeof applyAuthoredCommand>[2],
      true,
    );
  }

  function ownerRecord(
    store: TestAuthoredStore,
    namespace: string,
    slug: string,
    extra: Record<string, unknown> = {},
  ) {
    return ownerWrite(store, {
      op: "create",
      namespace,
      slug,
      title: `Fictional ${slug}`,
      markdown: "Synthetic.",
      kind: "person",
      ...extra,
    }).page;
  }

  it("offers no graph, link or unlink tool unless granted", async () => {
    const { app } = fixture({
      grants: new MutableGrants([
        grant({ id: "g", operations: ["get", "list", "history", "create", "patch", "archive"] }),
      ]),
    });
    const tools = await authoredTools(await connect(app, "conn"));
    expect(tools).not.toContain("authored_graph");
    expect(tools).not.toContain("authored_link");
    expect(tools).not.toContain("authored_unlink");
  });

  it("offers graph read-only and link and unlink when granted", async () => {
    const { app } = fixture({
      grants: new MutableGrants([grant({ id: "g", operations: ["graph", "link", "unlink"] })]),
    });
    const client = await connect(app, "conn");
    const tools = (await client.listTools()).tools.filter((t) => t.name.startsWith("authored_"));
    expect(tools.map((t) => t.name).sort()).toEqual([
      "authored_graph",
      "authored_link",
      "authored_unlink",
    ]);
    expect(tools.find((t) => t.name === "authored_graph")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "authored_link")?.annotations?.readOnlyHint).toBe(false);
  });

  it("hides the owner's private records exactly like missing pages", async () => {
    const { app, store } = fixture({ grants: new MutableGrants([grant({ id: "g" })]) });
    const own = ownerRecord(store, "research", "maya-reeves");
    const shared = ownerRecord(store, "research", "studio-northstar", {
      kind: "company",
      visibility: "shared",
      metadata: { city: "Example City" },
    });
    const client = await connect(app, "conn");
    const listed = await call(client, "authored_list", {});
    expect(listed.structuredContent).toEqual({
      pages: [
        {
          id: shared.id,
          namespace: "research",
          slug: "studio-northstar",
          title: "Fictional studio-northstar",
          kind: "company",
          revision: 1,
          archived: false,
          updatedAt: expect.any(Number),
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain("maya-reeves");
    const hidden = await call(client, "authored_get", { id: own.id });
    const missing = await call(client, "authored_get", { id: crypto.randomUUID() });
    expect(code(hidden)).toBe("AUTHORED_NOT_FOUND");
    expect(hidden.structuredContent).toEqual(missing.structuredContent);
    expect(code(await call(client, "authored_history", { id: own.id }))).toBe("AUTHORED_NOT_FOUND");
    expect(
      code(
        await call(client, "authored_patch", {
          requestId: requestId(),
          id: own.id,
          expectedRevision: 1,
          title: "x",
        }),
      ),
    ).toBe("AUTHORED_NOT_FOUND");
    const got = await call(client, "authored_get", { id: shared.id });
    expect(got.structuredContent).toMatchObject({
      page: { kind: "company", visibility: "shared", metadata: { city: "Example City" } },
    });
    expect(
      (await call(client, "authored_list", { kind: "company" })).structuredContent,
    ).toMatchObject({ pages: [{ id: shared.id }] });
    expect((await call(client, "authored_list", { kind: "person" })).structuredContent).toEqual({
      pages: [],
    });
    expect(store.head(own.id)?.revision).toBe(1);
  });

  it("remembers, forgets and restores with the existing tools", async () => {
    const { app, store } = fixture({
      grants: new MutableGrants([
        grant({
          id: "g",
          namespaces: MEMORY,
          operations: ["get", "list", "create", "patch", "archive", "restore"],
        }),
      ]),
    });
    const client = await connect(app, "conn");
    // A private memory: written, but only a receipt comes back.
    const privateArgs = {
      requestId: requestId(),
      namespace: "memory",
      slug: "prefers-tea",
      title: "Prefers tea",
      markdown: "Synthetic preference.",
      kind: "preference",
    };
    const remembered = await call(client, "authored_create", privateArgs);
    expect(remembered.structuredContent).toEqual({
      receipt: { id: expect.any(String), namespace: "memory", revision: 1, archived: false },
      replayed: false,
    });
    const privateId = (remembered.structuredContent!["receipt"] as { id: string }).id;
    expect(store.head(privateId)).toMatchObject({ kind: "preference", visibility: "owner" });
    expect((await call(client, "authored_create", privateArgs)).structuredContent).toMatchObject({
      receipt: { id: privateId },
      replayed: true,
    });

    // A shared memory reads back, and forget is a reversible archive.
    const shared = await call(client, "authored_create", {
      requestId: requestId(),
      namespace: "memory",
      slug: "studio-hours",
      title: "Studio hours",
      markdown: "Synthetic fact.",
      kind: "fact",
      visibility: "shared",
    });
    const page = shared.structuredContent!["page"] as { id: string; kind: string };
    expect(page.kind).toBe("fact");
    const forgotten = await call(client, "authored_archive", {
      requestId: requestId(),
      id: page.id,
      expectedRevision: 1,
    });
    expect(forgotten.structuredContent).toMatchObject({ page: { archived: true, revision: 2 } });
    const restored = await call(client, "authored_restore", {
      requestId: requestId(),
      id: page.id,
      expectedRevision: 2,
    });
    expect(restored.structuredContent).toMatchObject({ page: { archived: false, revision: 3 } });
  });

  it("appends to the journal, which needs a day", async () => {
    const { app, store } = fixture({
      grants: new MutableGrants([
        grant({ id: "g", namespaces: MEMORY, operations: ["get", "list", "create", "patch"] }),
      ]),
    });
    const client = await connect(app, "conn");
    const entry = {
      requestId: requestId(),
      namespace: "journal",
      slug: "2026-12-27-standup",
      title: "Standup",
      markdown: "Synthetic entry.",
      kind: "journal",
      visibility: "shared",
    };
    // The tool's input schema refuses it before the store.
    expect((await call(client, "authored_create", entry)).isError).toBe(true);
    expect(store.revisionCount()).toBe(0);
    const created = await call(client, "authored_create", { ...entry, occurredOn: "2026-12-27" });
    expect(created.structuredContent).toMatchObject({
      page: { kind: "journal", occurredOn: "2026-12-27", revision: 1 },
    });
    const id = (created.structuredContent!["page"] as { id: string }).id;
    const appended = await call(client, "authored_patch", {
      requestId: requestId(),
      id,
      expectedRevision: 1,
      markdown: "Synthetic entry.\n\nLater: a second synthetic line.",
    });
    expect(appended.structuredContent).toMatchObject({ page: { revision: 2 } });
    const day = await call(client, "authored_list", { kind: "journal", occurredOn: "2026-12-27" });
    expect(day.structuredContent).toMatchObject({
      pages: [{ id, kind: "journal", occurredOn: "2026-12-27" }],
    });
    const retyped = await call(client, "authored_patch", {
      requestId: requestId(),
      id,
      expectedRevision: 2,
      title: "x",
      kind: "note",
    });
    expect(retyped.isError).toBe(true);
    expect(store.head(id)).toMatchObject({ kind: "journal", revision: 2 });
  });

  it("links, reads the graph and unlinks, never showing provenance or hidden edges", async () => {
    const { app, store } = fixture({
      grants: new MutableGrants([
        grant({ id: "g", operations: ["get", "graph", "link", "unlink"] }),
      ]),
    });
    const maya = store.seed("research", "maya-reeves");
    const studio = store.seed("research", "studio-northstar");
    const secret = ownerRecord(store, "research", "quiet-partner");
    const other = store.seed("elsewhere", "harbor-fund");
    ownerWrite(store, {
      op: "link",
      id: secret.id,
      expectedRevision: 1,
      toId: studio.id,
      predicate: "owns",
      visibility: "shared",
    });
    ownerWrite(store, {
      op: "link",
      id: other.id,
      expectedRevision: 1,
      toId: studio.id,
      predicate: "invested_in",
      visibility: "shared",
    });
    ownerWrite(store, {
      op: "link",
      id: maya.id,
      expectedRevision: 1,
      toId: studio.id,
      predicate: "advises",
    });
    const client = await connect(app, "conn");

    const linked = await call(client, "authored_link", {
      requestId: requestId(),
      id: maya.id,
      expectedRevision: 2,
      toId: studio.id,
      predicate: "Works at",
      validFrom: "2024-01-01",
      visibility: "shared",
    });
    expect(linked.structuredContent).toMatchObject({
      page: { id: maya.id, revision: 3 },
      replayed: false,
      edge: { fromId: maya.id, toId: studio.id, predicate: "works_at", label: "Works at" },
    });
    expect(JSON.stringify(linked)).not.toMatch(/provenance|actorId/);

    const graph = await call(client, "authored_graph", { id: studio.id });
    const edges = graph.structuredContent!["edges"] as Array<Record<string, unknown>>;
    expect(edges.map((e) => [e["direction"], e["predicate"]])).toEqual([["in", "works_at"]]);
    expect(JSON.stringify(graph)).not.toMatch(
      /provenance|actorId|quiet-partner|harbor-fund|advises/,
    );
    expect(
      (await call(client, "authored_graph", { id: studio.id, asOf: "2023-12-31" }))
        .structuredContent,
    ).toEqual({ edges: [] });
    expect(code(await call(client, "authored_graph", { id: secret.id }))).toBe(
      "AUTHORED_NOT_FOUND",
    );

    expect(
      code(
        await call(client, "authored_link", {
          requestId: requestId(),
          id: maya.id,
          expectedRevision: 3,
          toId: other.id,
          predicate: "knows",
        }),
      ),
    ).toBe("AUTHORED_NOT_FOUND");
    expect(
      code(
        await call(client, "authored_unlink", {
          requestId: requestId(),
          id: maya.id,
          expectedRevision: 3,
          toId: studio.id,
          predicate: "advises",
        }),
      ),
    ).toBe("AUTHORED_NOT_FOUND");

    const unlinked = await call(client, "authored_unlink", {
      requestId: requestId(),
      id: maya.id,
      expectedRevision: 3,
      toId: studio.id,
      predicate: "works_at",
      validFrom: "2024-01-01",
    });
    expect(unlinked.structuredContent).toMatchObject({
      page: { revision: 4 },
      edge: { predicate: "works_at", retiredAt: expect.any(Number) },
    });
    expect((await call(client, "authored_graph", { id: studio.id })).structuredContent).toEqual({
      edges: [],
    });
  });

  it("answers link and unlink the same whether or not the owner keeps a hidden edge", async () => {
    // Each run has its own store with the same pages; only ids, times and the
    // owner's own revision differ by construction.
    const transcript = async (hidden: boolean) => {
      const { app, store } = fixture({
        grants: new MutableGrants([
          grant({ id: "g", operations: ["get", "graph", "link", "unlink"] }),
        ]),
      });
      const maya = store.seed("research", "maya-reeves");
      const fund = store.seed("research", "harbor-fund");
      if (hidden)
        ownerWrite(store, {
          op: "link",
          id: maya.id,
          expectedRevision: 1,
          toId: fund.id,
          predicate: "advises",
        });
      const base = store.head(maya.id)!.revision;
      const ids = new Map([
        [maya.id, "<maya>"],
        [fund.id, "<fund>"],
      ]);
      const strip = (value: unknown): unknown =>
        JSON.parse(
          JSON.stringify(value)
            .replace(/"[0-9a-f-]{36}"/g, (id) => `"${ids.get(id.slice(1, -1)) ?? "<edge>"}"`)
            .replace(/"(createdAt|updatedAt|retiredAt)":\d+/g, '"$1":0')
            .replace(/"revision":(\d+)/g, (_, n: string) => `"revision":${Number(n) - base}`),
        );
      const client = await connect(app, "conn");
      const steps: unknown[] = [];
      const send = async (tool: string, extra: Record<string, unknown>) => {
        const result = await call(client, tool, {
          requestId: requestId(),
          id: maya.id,
          expectedRevision: store.head(maya.id)!.revision,
          toId: fund.id,
          predicate: "advises",
          ...extra,
        });
        steps.push({
          isError: result.isError ?? false,
          content: strip(result.structuredContent ?? result.content),
        });
      };
      await send("authored_unlink", {});
      await send("authored_link", { visibility: "shared" });
      await send("authored_link", { visibility: "shared" });
      await send("authored_link", {});
      await send("authored_unlink", {});
      await send("authored_unlink", {});
      await send("authored_link", {});
      await send("authored_link", {});
      steps.push(strip((await call(client, "authored_graph", { id: maya.id })).structuredContent));
      return steps;
    };
    const quiet = await transcript(false);
    expect(await transcript(true)).toEqual(quiet);
    expect(quiet.map((s) => (s as { isError?: boolean }).isError)).toEqual([
      true,
      false,
      true,
      true,
      false,
      true,
      false,
      true,
      undefined,
    ]);
  });

  it("returns a receipt and the edge to a caller that may link but not read", async () => {
    const { app, store } = fixture({
      grants: new MutableGrants([grant({ id: "g", operations: ["link"] })]),
    });
    const maya = store.seed("research", "maya-reeves");
    const studio = store.seed("research", "studio-northstar");
    const client = await connect(app, "conn");
    const linked = await call(client, "authored_link", {
      requestId: requestId(),
      id: maya.id,
      expectedRevision: 1,
      toId: studio.id,
      predicate: "works_at",
    });
    expect(linked.structuredContent).toMatchObject({
      receipt: { id: maya.id, revision: 2 },
      edge: { predicate: "works_at", visibility: "owner" },
    });
    expect(JSON.stringify(linked)).not.toContain("Synthetic body");
  });

  it("refuses in the writer a link whose target namespace was revoked while it waits", async () => {
    const grants = new MutableGrants([
      grant({ id: "g", namespaces: ["research", "people"], operations: ["get", "link"] }),
    ]);
    const { app, store } = fixture({ grants });
    const maya = store.seed("people", "maya-reeves");
    const studio = store.seed("research", "studio-northstar");
    const client = await connect(app, "conn");
    store.beforeWrite = () => {
      grants.grants = [grant({ id: "g", namespaces: ["people"], operations: ["get", "link"] })];
    };
    const result = await call(client, "authored_link", {
      requestId: requestId(),
      id: maya.id,
      expectedRevision: 1,
      toId: studio.id,
      predicate: "works_at",
    });
    expect(code(result)).toBe("AUTHORED_ACCESS_CHANGED");
    expect(store.head(maya.id)?.revision).toBe(1);
  });
});
