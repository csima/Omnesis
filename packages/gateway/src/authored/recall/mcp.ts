// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * `authored_recall` on `/mcp`: an agent's search over the authored pages it
 * may already list and read. No new grant: search is discovery, so it needs
 * both `list` and `get` in the same namespace — a lone `get` (read a page
 * whose id you already know) never lets a caller find pages. The tool is
 * listed only when some namespace grants both, every call reads the grants
 * afresh, and hits are filtered again against the grants as they are after
 * the read. A hit is an active page whose visibility is `shared`; owner-only
 * pages, the owner's Omnesis sources, proposals and the daily journal are
 * never reached.
 */

import { allows, namespacesForAll, resolveAuthoredAccess } from "../access/authority.js";
import { AuthoredToolError, authoredCaller, toolRefusal } from "../api/mcp.js";
import { queryTerms, searchAuthoredPages } from "./pages.js";
import { recallToolInput } from "./schemas.js";
import { RECALL_LIMITS, type RecallHit, type RecallScope } from "./types.js";
import type { AuthoredGrantSource } from "../access/grants.js";
import type { Db } from "../../data/types.js";
import type { McpToolRegistrar } from "../../http/routes/mcp-streamable.js";

const SCOPES: ReadonlySet<RecallScope> = new Set(["memory", "journal"]);
/** Search finds pages, so it needs what finding and reading need: both, in one namespace. */
const NEEDS = ["list", "get"] as const;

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
      if (namespacesForAll(access().discoverableIn, NEEDS).length === 0) return;
      const search = (args: unknown): RecallToolResult => {
        const parsed = recallToolInput.safeParse(args ?? {});
        if (!parsed.success) throw new AuthoredToolError("AUTHORED_INVALID");
        const current = access();
        const namespaces = namespacesForAll(current.allowed, NEEDS);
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
            .filter(
              (hit) =>
                hit.namespace !== undefined &&
                NEEDS.every((op) => allows(after, op, hit.namespace as string)),
            )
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
            "Search the authored pages you may list and read, best match first. Returns titles, a short snippet and each page's id and revision; read a page with authored_get. text is 1–200 characters; limit is 1–20 (default 10).",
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
