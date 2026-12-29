// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The authored module's transport: the owner's portal routes and the agents'
 * MCP tools over the contract's store. Built once at boot, and only when
 * `OMNESIS_AUTHORED=1` was set when the process started.
 */

import { readAuthored } from "../store/repository.js";
import { AuthoredGrantsFile, type AuthoredGrantSource } from "../access/grants.js";
import { createRecallApi, pipelineDocumentSearch, recallEnabled } from "../recall/index.js";
import { mountAuthoredRoutes } from "./http.js";
import { authoredMcpRegistrar } from "./mcp.js";
import type { AuthoredStorePort } from "./port.js";
import type { RecallApi } from "../recall/index.js";
import type { RecallDocumentSearch } from "../recall/sources.js";
import type { SearchPipeline } from "../../search/pipeline.js";
import type { Db } from "../../data/types.js";
import type { McpToolRegistrar } from "../../http/routes/mcp-streamable.js";
import type { RouteApp } from "../../http/routes/types.js";
import type { WriteGate } from "../../write-gate.js";

export interface AuthoredApi {
  mount(app: RouteApp): void;
  readonly mcp: McpToolRegistrar;
}

export function createAuthoredApi(deps: {
  /** The reader handle. */
  db: Db;
  writeGate: WriteGate;
  /** Where the owner-only `authored-grants.json` lives. */
  configDir: string;
  /** Substitutes for tests. */
  store?: AuthoredStorePort;
  grants?: AuthoredGrantSource;
  now?: () => number;
  /**
   * The owner's corpus search for recall (`OMNESIS_AUTHORED_RECALL=1`);
   * without one, recall searches authored pages only.
   */
  searchPipeline?: Pick<SearchPipeline, "search">;
  /** Substitute for tests. */
  recallDocuments?: RecallDocumentSearch;
}): AuthoredApi {
  const store: AuthoredStorePort = deps.store ?? {
    read: (actor, query) => readAuthored(deps.db, actor, query),
    write: (actor, command, agent) =>
      deps.writeGate.writeAuthored(
        actor,
        command,
        agent && { ...agent, configDir: deps.configDir },
      ),
  };
  const grants = deps.grants ?? new AuthoredGrantsFile(deps.configDir);
  const authoredMcp = authoredMcpRegistrar({
    store,
    grants,
    ...(deps.now ? { now: deps.now } : {}),
  });
  // Recall is its own opt-in on top of the authored module.
  const documents =
    deps.recallDocuments ??
    (deps.searchPipeline ? pipelineDocumentSearch(deps.searchPipeline) : undefined);
  const recall: RecallApi | null = recallEnabled()
    ? createRecallApi({
        db: deps.db,
        write: (actor, command) => deps.writeGate.writeRecall(actor, command),
        grants,
        ...(documents ? { documents } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      })
    : null;
  return {
    mount: (app) => {
      mountAuthoredRoutes(app, { store });
      recall?.mount(app);
    },
    mcp: {
      register: (server, context) => {
        authoredMcp.register(server, context);
        recall?.mcp.register(server, context);
      },
    },
  };
}
