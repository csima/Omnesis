// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The authored page tools on `/mcp`: `authored_list`, `authored_get`,
 * `authored_history`, `authored_graph`, `authored_create`, `authored_patch`,
 * `authored_archive`, `authored_restore`, `authored_revert`, `authored_link`
 * and `authored_unlink`.
 *
 * A request's server lists them only when the call has Direct access (after
 * any host-agent intersection) and the owner's authored grants give the
 * connection — and on a bound connection, the verified agent and every agent
 * that asked it — that operation somewhere. Answer, Direct or Notes alone
 * give nothing here.
 *
 * Every call then decides again from a fresh read of the grants:
 *
 *   1. the call is refused if its bound connection carried no host identity
 *      (the ledger wrapper does this before anything runs);
 *   2. the operation must be granted in the page's namespace; a page outside
 *      the granted namespaces is reported as not found, never as forbidden,
 *      so its existence does not leak;
 *   3. before a write, the grants are checked again; the write then carries
 *      the call's authority to the writer, which checks the grants and the
 *      connection's own authority (token, grant revision, Direct rule, host
 *      agent grants) once more inside the write transaction, so a revocation
 *      that lands while the write waits refuses it and nothing is written;
 *   4. after a write, the grants are checked again, and the result is
 *      released only when the access-ledger row lands while the connection's
 *      authority still holds.
 *
 * A list returns titles and revisions, not bodies; a page body is returned
 * only to a caller granted `get` in its namespace, and a write's result is a
 * receipt without the body otherwise. Errors are fixed sentences with the
 * store's public code; store messages never reach an agent.
 *
 * A page whose visibility is `owner` is the owner's alone: whatever the
 * grants, an agent never lists, reads, links or changes it, and it is not
 * found when named. An agent may create one (a typed record is `owner`
 * unless it says `shared`); it then gets only the receipt. A graph shows an
 * agent only `shared` edges between `shared`, unarchived pages in namespaces
 * it holds `graph` in, and never who made an edge or how. A link or unlink
 * needs the operation in the namespaces of both pages; the writer checks
 * both again under the write lock.
 */

import { createLogger } from "@omnesis/core";

import { ForbiddenError, HttpError } from "../../http/errors.js";
import {
  actorFor,
  allows,
  namespacesFor,
  resolveAuthoredAccess,
  type AuthoredAccess,
  type AuthoredMcpCaller,
} from "../access/authority.js";
import {
  authoredErrorCode,
  isAuthoredAccessChanged,
  type AuthoredErrorCode,
} from "../access/errors.js";
import {
  AUTHORED_OPERATIONS,
  isAuthoredWriteOperation,
  type AuthoredGrantSource,
  type AuthoredOperation,
  type AuthoredWriteOperation,
} from "../access/grants.js";
import { authoredToolInputs } from "./schemas.js";
import type { AuthoredStorePort } from "./port.js";
import type { AuthoredConnectionAuthority } from "../access/writer.js";
import type { AuthoredCommand, AuthoredEdge, AuthoredPage, AuthoredWriteResult } from "../index.js";
import type { McpServer } from "@modelcontextprotocol/server";
import type { McpToolInvocationAuditInput } from "../../access/types.js";
import type {
  McpToolRegistrar,
  McpToolRegistrationContext,
} from "../../http/routes/mcp-streamable.js";
import type { z } from "zod";

const log = createLogger("gateway:authored-mcp");

export interface AuthoredMcpDeps {
  store: AuthoredStorePort;
  grants: AuthoredGrantSource;
  now?: () => number;
}

/** A refusal or failure an agent may read: a public code and a fixed sentence. */
export class AuthoredToolError extends HttpError {
  constructor(
    readonly authoredCode: AuthoredErrorCode | "AUTHORED_ACCESS_CHANGED" | "AUTHORED_UNAVAILABLE",
  ) {
    super(
      authoredCode === "AUTHORED_UNAVAILABLE" ? 503 : TOOL_STATUS[authoredCode],
      authoredCode,
      TOOL_MESSAGES[authoredCode],
    );
    this.name = "AuthoredToolError";
  }
}

const TOOL_STATUS = {
  AUTHORED_CONFLICT: 409,
  AUTHORED_INVALID: 400,
  AUTHORED_NOT_FOUND: 404,
  AUTHORED_FORBIDDEN: 403,
  AUTHORED_ACCESS_CHANGED: 403,
} as const;

const TOOL_MESSAGES: Record<AuthoredToolError["authoredCode"], string> = {
  AUTHORED_CONFLICT:
    "The request conflicts with the page as it stands: expectedRevision is stale, the slug is taken in that namespace, or the requestId was used before with different input. Read the page again before retrying.",
  AUTHORED_INVALID: "The request is not valid for this page.",
  AUTHORED_NOT_FOUND: "No such page.",
  AUTHORED_FORBIDDEN: "This connection's authored grant does not allow that operation there.",
  AUTHORED_ACCESS_CHANGED:
    "This connection's access changed during the call, so its result was withheld. A write may have been committed; read the page again before retrying with the same requestId.",
  AUTHORED_UNAVAILABLE: "Omnesis could not complete the authored operation. Try again later.",
};

const TOOL_TEXT: Record<AuthoredOperation, { title: string; description: string }> = {
  list: {
    title: "AUTHORED — List pages",
    description:
      "List authored pages you may list: id, namespace, slug, title, kind, occurredOn, revision, archived and updatedAt (epoch ms), archived pages included. Name a namespace, a kind or an occurredOn day (YYYY-MM-DD) to narrow it. Bodies are not included; use authored_get.",
  },
  get: {
    title: "AUTHORED — Read a page",
    description: "Read one authored page by id, with its Markdown body and current revision.",
  },
  history: {
    title: "AUTHORED — Page history",
    description:
      "Read every revision of one authored page, newest first, with each revision's body.",
  },
  graph: {
    title: "AUTHORED — Page relationships",
    description:
      "Read the relationships of one authored page, both directions: fromId, toId, predicate, label, validFrom/validTo (inclusive days), direction (out or in) and the other page's id, namespace, slug, title and kind. asOf (YYYY-MM-DD) keeps only relationships valid that day. Relationships you may not see are left out.",
  },
  create: {
    title: "AUTHORED — Create a page",
    description:
      "Create an authored page or record. namespace and slug are lowercase ASCII letters, digits and hyphens, starting with a letter or digit, at most 80; they never change. title is 1–200 characters, markdown 1–65 536. kind is decision (default), fact, preference, note, person, company, commitment or journal; a journal needs occurredOn (YYYY-MM-DD). visibility is owner (only the owner may read it; you get a receipt) or shared; it defaults to shared for a decision and owner otherwise. metadata is an optional JSON object. kind, occurredOn, visibility and metadata never change. requestId is a UUID you generate; retrying with the same requestId and input returns the original result. To remember something, create a fact, preference or note in namespace memory; to keep a day's journal, create a journal in namespace journal.",
  },
  patch: {
    title: "AUTHORED — Edit a page",
    description:
      "Change an authored page's title and/or markdown. expectedRevision is the revision you read; a stale one is refused as a conflict. requestId is a UUID you generate, reused on retries.",
  },
  archive: {
    title: "AUTHORED — Archive a page",
    description:
      "Archive (forget) an authored page; it stays in history, its relationships are hidden, and authored_restore brings it back. expectedRevision is the revision you read. requestId is a UUID you generate, reused on retries.",
  },
  restore: {
    title: "AUTHORED — Restore a page",
    description:
      "Restore an archived authored page. expectedRevision is the revision you read. requestId is a UUID you generate, reused on retries.",
  },
  revert: {
    title: "AUTHORED — Revert a page",
    description:
      "Make an earlier revision's content the page's new head. targetRevision is the revision to bring back; expectedRevision is the revision you read. requestId is a UUID you generate, reused on retries.",
  },
  link: {
    title: "AUTHORED — Relate two pages",
    description:
      "Add a relationship from page id to page toId, such as works_at or invested_in. predicate is normalized to lowercase words joined by underscores; label keeps your wording. validFrom and validTo are optional inclusive days (YYYY-MM-DD). visibility defaults to owner (only the owner sees it). expectedRevision is the revision of page id you read; the page takes a new revision. requestId is a UUID you generate, reused on retries.",
  },
  unlink: {
    title: "AUTHORED — Remove a relationship",
    description:
      "Retire the relationship from page id to page toId with that predicate (and validFrom, when it has one). It stays in history. expectedRevision is the revision of page id you read; the page takes a new revision. requestId is a UUID you generate, reused on retries.",
  },
};

export function authoredMcpRegistrar(deps: AuthoredMcpDeps): McpToolRegistrar {
  return { register: (server, context) => registerAuthoredMcpTools(server, context, deps) };
}

function registerAuthoredMcpTools(
  server: McpServer,
  context: McpToolRegistrationContext,
  deps: AuthoredMcpDeps,
): void {
  if (!context.direct) return;
  const now = deps.now ?? Date.now;
  const caller = authoredCaller(context);
  const access = () => resolveAuthoredAccess(deps.grants.load(), caller, now());
  const discoverable = access().discoverable;
  for (const op of AUTHORED_OPERATIONS) {
    if (!discoverable.has(op)) continue;
    const write = isAuthoredWriteOperation(op);
    server.registerTool(
      `authored_${op}`,
      {
        ...TOOL_TEXT[op],
        inputSchema: authoredToolInputs[op],
        annotations: {
          readOnlyHint: !write,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args: unknown, extra: { mcpReq: { signal: AbortSignal } }) => {
        try {
          const result = await context.auditedDirect(
            `authored_${op}`,
            extra.mcpReq.signal,
            (authority) => run(op, args, authority),
          );
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result) }],
            structuredContent: result,
          };
        } catch (error) {
          const refusal = toolRefusal(error);
          return {
            content: [{ type: "text" as const, text: refusal.message }],
            structuredContent: { code: refusal.code, error: refusal.message },
            isError: true,
          };
        }
      },
    );
  }

  async function run(
    op: AuthoredOperation,
    args: unknown,
    authority: McpToolInvocationAuditInput,
  ): Promise<Record<string, unknown>> {
    const current = access();
    if (namespacesFor(current, op).length === 0) throw new AuthoredToolError("AUTHORED_FORBIDDEN");
    switch (op) {
      case "list":
        return list(current, parse(authoredToolInputs.list, args));
      case "get": {
        const { id } = parse(authoredToolInputs.get, args);
        return { page: await readVisible(current, "get", id) };
      }
      case "history":
        return history(current, parse(authoredToolInputs.history, args).id);
      case "graph":
        return graph(current, parse(authoredToolInputs.graph, args));
      default:
        return write(current, op, args, authority);
    }
  }

  async function list(
    current: AuthoredAccess,
    input: z.infer<typeof authoredToolInputs.list>,
  ): Promise<Record<string, unknown>> {
    if (input.namespace !== undefined && !allows(current, "list", input.namespace)) {
      throw new AuthoredToolError("AUTHORED_FORBIDDEN");
    }
    const result = await storeCall(() =>
      deps.store.read(actorFor(current, "list"), {
        op: "list",
        ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.occurredOn !== undefined ? { occurredOn: input.occurredOn } : {}),
      }),
    );
    const pages = "pages" in result ? result.pages : [];
    return {
      pages: pages
        .filter((page) => allows(current, "list", page.namespace) && shared(page))
        .filter((page) => input.namespace === undefined || page.namespace === input.namespace)
        .map(({ id, namespace, slug, title, kind, occurredOn, revision, archived, updatedAt }) => ({
          id,
          namespace,
          slug,
          title,
          kind,
          ...(occurredOn !== undefined ? { occurredOn } : {}),
          revision,
          archived,
          updatedAt,
        })),
    };
  }

  async function graph(
    current: AuthoredAccess,
    input: z.infer<typeof authoredToolInputs.graph>,
  ): Promise<Record<string, unknown>> {
    await readVisible(current, "graph", input.id);
    const result = await storeCall(
      () =>
        deps.store.read(actorFor(current, "graph"), {
          op: "graph",
          id: input.id,
          ...(input.asOf !== undefined ? { asOf: input.asOf } : {}),
        }),
      true,
    );
    const edges = "edges" in result ? result.edges : [];
    return {
      edges: edges
        .filter(
          (edge) =>
            (edge.fromId === input.id || edge.toId === input.id) &&
            edge.visibility === "shared" &&
            edge.peer.visibility === "shared" &&
            allows(current, "graph", edge.peer.namespace),
        )
        .map(agentEdge),
    };
  }

  async function history(current: AuthoredAccess, id: string): Promise<Record<string, unknown>> {
    const result = await storeCall(
      () => deps.store.read(actorFor(current, "history"), { op: "history", id }),
      true,
    );
    const pages = "pages" in result ? result.pages : [];
    if (
      pages.length === 0 ||
      pages.some(
        (page) => page.id !== id || !allows(current, "history", page.namespace) || !shared(page),
      )
    ) {
      throw new AuthoredToolError("AUTHORED_NOT_FOUND");
    }
    // Who wrote each revision and why stays with the owner, whatever the store returns.
    return { pages: pages.map(snapshot) };
  }

  /** A page the operation may see, or not found — whether it is hidden or absent. */
  async function readVisible(
    current: AuthoredAccess,
    op: AuthoredOperation,
    id: string,
  ): Promise<AuthoredPage> {
    const result = await storeCall(
      () => deps.store.read({ ...actorFor(current, op), write: false }, { op: "get", id }),
      true,
    );
    const page = "page" in result ? result.page : undefined;
    if (!page || page.id !== id || !allows(current, op, page.namespace) || !shared(page)) {
      throw new AuthoredToolError("AUTHORED_NOT_FOUND");
    }
    return page;
  }

  async function write(
    current: AuthoredAccess,
    op: AuthoredWriteOperation,
    args: unknown,
    authority: McpToolInvocationAuditInput,
  ): Promise<Record<string, unknown>> {
    const command = commandFor(op, args);
    const byId = op !== "create";
    let namespace: string;
    if (byId) {
      namespace = (await readVisible(current, op, command.id!)).namespace;
    } else {
      namespace = command.namespace!;
      if (!allows(current, op, namespace)) throw new AuthoredToolError("AUTHORED_FORBIDDEN");
    }
    // The owner's grants as they are now; the writer asks again, with the
    // connection's own authority, under the write lock.
    const before = access();
    if (!allows(before, op, namespace)) throw new AuthoredToolError("AUTHORED_ACCESS_CHANGED");
    const result: AuthoredWriteResult = await storeCall(
      () =>
        deps.store.write(actorFor(before, op), command, {
          connection: connectionAuthority(authority),
          caller,
          operation: op,
        }),
      byId,
    );
    log.info(
      `connection ${context.connection.principalId}${caller.kind === "host-agent" ? ` agent ${caller.agent.agent}` : ""} ${op} page=${result.page.id} revision=${result.page.revision}${result.edge ? ` edge=${result.edge.id}` : ""} grants=${before.grantIds.join(",")}${result.replayed ? " (replayed)" : ""}`,
    );
    if (result.page.namespace !== namespace) throw new AuthoredToolError("AUTHORED_ACCESS_CHANGED");
    const after = access();
    if (!allows(after, op, namespace)) throw new AuthoredToolError("AUTHORED_ACCESS_CHANGED");
    const edge = result.edge;
    if (edge && !allows(after, op, edge.peer.namespace)) {
      throw new AuthoredToolError("AUTHORED_ACCESS_CHANGED");
    }
    const extra = edge ? { edge: agentEdge(edge) } : {};
    if (allows(after, "get", namespace) && shared(result.page)) {
      return { page: snapshot(result.page), replayed: result.replayed, ...extra };
    }
    const { id, revision, archived } = result.page;
    return { receipt: { id, namespace, revision, archived }, replayed: result.replayed, ...extra };
  }
}

/** The connection's identity as the writer checks it on the access ledger. */
function connectionAuthority(authority: McpToolInvocationAuditInput): AuthoredConnectionAuthority {
  const {
    accessTokenId,
    capability,
    credentialId,
    grantId,
    grantRevision,
    hostCaller,
    oauthClientId,
    principalId,
  } = authority;
  return {
    accessTokenId,
    capability,
    credentialId,
    grantId,
    grantRevision,
    hostCaller,
    oauthClientId,
    principalId,
  };
}

/** The page fields an agent may read: never a revision's actor, reason or op. */
function snapshot(page: AuthoredPage): AuthoredPage {
  const {
    id,
    namespace,
    slug,
    title,
    markdown,
    revision,
    archived,
    createdAt,
    updatedAt,
    kind,
    visibility,
    occurredOn,
    metadata,
  } = page;
  return {
    id,
    namespace,
    slug,
    title,
    markdown,
    revision,
    archived,
    createdAt,
    updatedAt,
    kind,
    visibility,
    ...(occurredOn !== undefined ? { occurredOn } : {}),
    metadata,
  };
}

/** Only a `shared` page is ever an agent's to see; an `owner` page is the owner's alone. */
function shared(page: Pick<AuthoredPage, "visibility">): boolean {
  return page.visibility === "shared";
}

/** An edge as an agent may read it: never who made it or how. */
function agentEdge(edge: AuthoredEdge): AuthoredEdge {
  const { actorId: _actorId, provenance: _provenance, ...rest } = edge;
  return { ...rest, peer: { ...edge.peer } };
}

export function authoredCaller(context: McpToolRegistrationContext): AuthoredMcpCaller {
  const principalId = context.connection.principalId;
  switch (context.host.kind) {
    case "unbound":
      return { kind: "connection", principalId };
    case "unidentified":
      return { kind: "unidentified", principalId };
    case "authorized":
      return {
        kind: "host-agent",
        principalId,
        agent: { ...context.host.caller },
        delegators: context.host.delegators,
      };
  }
}

function commandFor(op: AuthoredWriteOperation, args: unknown): AuthoredCommand {
  switch (op) {
    case "create":
      return { op, ...parse(authoredToolInputs.create, args) };
    case "patch": {
      const input = parse(authoredToolInputs.patch, args);
      if (input.title === undefined && input.markdown === undefined) {
        throw new AuthoredToolError("AUTHORED_INVALID");
      }
      return { op, ...input };
    }
    case "archive":
      return { op, ...parse(authoredToolInputs.archive, args) };
    case "restore":
      return { op, ...parse(authoredToolInputs.restore, args) };
    case "revert":
      return { op, ...parse(authoredToolInputs.revert, args) };
    case "link":
      return { op, ...parse(authoredToolInputs.link, args) };
    case "unlink":
      return { op, ...parse(authoredToolInputs.unlink, args) };
  }
}

/** Validated again here: the call's arguments are never trusted on the SDK's word alone. */
function parse<S extends z.ZodTypeAny>(schema: S, args: unknown): z.infer<S> {
  const parsed = schema.safeParse(args ?? {});
  if (!parsed.success) throw new AuthoredToolError("AUTHORED_INVALID");
  return parsed.data;
}

/**
 * A store call with its failure in the agent's vocabulary. Where a page is
 * named by id, `forbidden` is reported as not found: an agent must not learn
 * that a page it may not see exists.
 */
async function storeCall<T>(call: () => T | Promise<T>, hideForbidden = false): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (isAuthoredAccessChanged(error)) throw new AuthoredToolError("AUTHORED_ACCESS_CHANGED");
    const code = authoredErrorCode(error);
    if (!code) throw error;
    throw new AuthoredToolError(
      hideForbidden && code === "AUTHORED_FORBIDDEN" ? "AUTHORED_NOT_FOUND" : code,
    );
  }
}

export function toolRefusal(error: unknown): { code: string; message: string } {
  if (error instanceof AuthoredToolError) {
    return { code: error.authoredCode, message: error.message };
  }
  if (error instanceof Error && error.name === "AccessAuthorityChangedError") {
    return {
      code: "AUTHORED_ACCESS_CHANGED",
      message: TOOL_MESSAGES.AUTHORED_ACCESS_CHANGED,
    };
  }
  if (error instanceof Error && error.name === "HostIdentityRequiredError") {
    return { code: "HOST_IDENTITY_REQUIRED", message: error.message };
  }
  if (error instanceof ForbiddenError) {
    return { code: "AUTHORED_FORBIDDEN", message: TOOL_MESSAGES.AUTHORED_FORBIDDEN };
  }
  log.warn(
    `authored tool failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
  );
  return { code: "AUTHORED_UNAVAILABLE", message: TOOL_MESSAGES.AUTHORED_UNAVAILABLE };
}
