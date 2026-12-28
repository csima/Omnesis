// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * `authored_recall` on `/mcp`: an agent's search over the authored pages it
 * may already read. No new grant: the tool is listed only when the owner's
 * authored grants give the connection `get` somewhere, and every call reads
 * the grants afresh. A hit is an active page in a namespace the caller holds
 * `get` in whose visibility is `shared`; owner-only pages, the owner's
 * Omnesis sources, proposals and the daily journal are never reached.
 */

import { allows, namespacesFor, resolveAuthoredAccess } from "../access/authority.js";
import { AuthoredToolError, authoredCaller, toolRefusal } from "../api/mcp.js";
import { queryTerms, searchAuthoredPages } from "./pages.js";
import { recallToolInput } from "./schemas.js";
import { RECALL_LIMITS, type RecallHit, type RecallScope } from "./types.js";
import type { AuthoredGrantSource } from "../access/grants.js";
import type { Db } from "../../data/types.js";
import type { McpToolRegistrar } from "../../http/routes/mcp-streamable.js";

const SCOPES: ReadonlySet<RecallScope> = new Set(["memory", "journal"]);

type RecallToolHit = Pick<
  RecallHit,
  | "ref"
  | "scope"
  | "title"
  | "snippet"
  | "score"
  | "updatedAt"
  | "namespace"
  | "slug"
  | "kind"
  | "revision"
  | "occurredOn"
>;
interface RecallToolResult {
  hits: RecallToolHit[];
}

export function recallMcpRegistrar(deps: {
  db: Db;
  grants: AuthoredGrantSource;
  now?: () => number;
}): McpToolRegistrar {
  const now = deps.now ?? Date.now;
  return {
    register(server, context) {
      if (!context.direct) return;
      const caller = authoredCaller(context);
      const access = () => resolveAuthoredAccess(deps.grants.load(), caller, now());
      if (!access().discoverable.has("get")) return;
      const search = (args: unknown): RecallToolResult => {
        const parsed = recallToolInput.safeParse(args ?? {});
        if (!parsed.success) throw new AuthoredToolError("AUTHORED_INVALID");
        const current = access();
        const namespaces = namespacesFor(current, "get");
        if (namespaces.length === 0) throw new AuthoredToolError("AUTHORED_FORBIDDEN");
        const hits = searchAuthoredPages(
          deps.db,
          { owner: false, namespaces },
          {
            terms: queryTerms(parsed.data.text),
            scopes: SCOPES,
            limit: Math.min(parsed.data.limit ?? 10, RECALL_LIMITS.mcpResultsMax),
          },
        );
        // The grants as they are now, after the read.
        const after = access();
        return {
          hits: hits
            .filter((hit) => hit.namespace !== undefined && allows(after, "get", hit.namespace))
            .map(
              ({
                ref,
                scope,
                title,
                snippet,
                score,
                updatedAt,
                namespace,
                slug,
                kind,
                occurredOn,
                revision,
              }) => ({
                ref,
                scope,
                title,
                snippet,
                score,
                updatedAt,
                namespace,
                slug,
                kind,
                revision,
                ...(occurredOn !== undefined ? { occurredOn } : {}),
              }),
            ),
        };
      };
      server.registerTool(
        "authored_recall",
        {
          title: "AUTHORED — Recall",
          description:
            "Search the authored Memory and Journal pages you may read, best match first. Returns titles, a short snippet and each page's id and revision; read a page with authored_get. text is 1–200 characters; limit is 1–20 (default 10).",
          inputSchema: recallToolInput,
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
        async (args: unknown, extra: { mcpReq: { signal: AbortSignal } }) => {
          try {
            const result = await context.auditedDirect(
              "authored_recall",
              extra.mcpReq.signal,
              // A synchronous read; a throw still reaches the audit as a rejection.
              () => new Promise<RecallToolResult>((resolve) => resolve(search(args))),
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
    },
  };
}
