// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The authored module's transport: the owner's portal routes and the agents'
 * MCP tools over the contract's store. Built once at boot, and only when
 * `OMNESIS_AUTHORED=1` was set when the process started.
 */

import { readAuthored } from "../store/repository.js";
import { AuthoredGrantsFile, type AuthoredGrantSource } from "../access/grants.js";
import { mountAuthoredRoutes } from "./http.js";
import { authoredMcpRegistrar } from "./mcp.js";
import type { AuthoredStorePort } from "./port.js";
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
  return {
    mount: (app) => mountAuthoredRoutes(app, { store }),
    mcp: authoredMcpRegistrar({
      store,
      grants,
      ...(deps.now ? { now: deps.now } : {}),
    }),
  };
}
