// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Authored recall: scoped search over active Memory and Journal pages and
 * the owner's Omnesis sources, evidence that is revalidated on every read,
 * owner-reviewed proposals, and the opt-in automatic daily journal. Built
 * only when `OMNESIS_AUTHORED=1` and `OMNESIS_AUTHORED_RECALL=1` at boot.
 */

import { mountRecallRoutes } from "./http.js";
import { recallMcpRegistrar } from "./mcp.js";
import { createRecallService, type RecallService } from "./service.js";
import type { AuthoredGrantSource } from "../access/grants.js";
import type { RecallDigestEngine } from "./digest-port.js";
import type { RecallDocumentSearch } from "./sources.js";
import type { RecallWriterCommand, RecallWriterResult } from "./store.js";
import type { AuthoredActor } from "../domain/types.js";
import type { Db } from "../../data/types.js";
import type { McpToolRegistrar } from "../../http/routes/mcp-streamable.js";
import type { RouteApp } from "../../http/routes/types.js";
import type { SearchPipeline } from "../../search/pipeline.js";

export { recallEnabled } from "./flag.js";

export interface RecallApi {
  mount(app: RouteApp): void;
  readonly mcp: McpToolRegistrar;
  readonly service: RecallService;
}

/** The owner's whole-corpus search, as recall reads it: literal text, no filter syntax. */
export function pipelineDocumentSearch(
  pipeline: Pick<SearchPipeline, "search">,
): RecallDocumentSearch {
  return {
    async search(text, limit, signal) {
      const response = await pipeline.search(
        { text, literal: true, limit },
        undefined,
        signal ? { signal } : undefined,
      );
      return response.results.map((result) => ({
        documentId: result.documentId,
        text: result.chunkText,
      }));
    },
  };
}

export function createRecallApi(deps: {
  db: Db;
  write: (actor: AuthoredActor, command: RecallWriterCommand) => Promise<RecallWriterResult>;
  grants: AuthoredGrantSource;
  documents?: RecallDocumentSearch;
  engine?: RecallDigestEngine;
  now?: () => number;
  defaultTimeZone?: () => string;
}): RecallApi {
  const service = createRecallService({
    db: deps.db,
    write: deps.write,
    ...(deps.documents ? { documents: deps.documents } : {}),
    ...(deps.engine ? { engine: deps.engine } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.defaultTimeZone ? { defaultTimeZone: deps.defaultTimeZone } : {}),
  });
  return {
    mount: (app) => mountRecallRoutes(app, { service }),
    mcp: recallMcpRegistrar({
      db: deps.db,
      grants: deps.grants,
      ...(deps.now ? { now: deps.now } : {}),
    }),
    service,
  };
}
