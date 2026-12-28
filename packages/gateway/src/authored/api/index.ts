// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The authored module's transport: the owner's portal routes and the agents'
 * MCP tools over the contract's store. Built once at boot, and only when
 * `OMNESIS_AUTHORED=1` was set when the process started.
 */

import { mcpInvocationAuthorityHolds } from "../../access/store-audit.js";
import { readAuthored } from "../index.js";
import { AuthoredGrantsFile, type AuthoredGrantSource } from "../access/grants.js";
import { mountAuthoredRoutes } from "./http.js";
import { authoredMcpRegistrar } from "./mcp.js";
import type { AuthoredStorePort } from "./port.js";
import type { Db } from "../../data/types.js";
import type { McpToolRegistrar } from "../../http/routes/mcp-streamable.js";
import type { RouteApp } from "../../http/routes/types.js";
import type { WriteGate } from "../../write-gate.js";

const AUTHORED_ENV_VAR = "OMNESIS_AUTHORED";

/** Whether the module is on: exactly `OMNESIS_AUTHORED=1`, read once at boot. */
export function authoredModuleEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[AUTHORED_ENV_VAR]?.trim() === "1";
}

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
    write: (actor, command) => deps.writeGate.writeAuthored(actor, command),
  };
  const grants = deps.grants ?? new AuthoredGrantsFile(deps.configDir);
  return {
    mount: (app) => mountAuthoredRoutes(app, { store }),
    mcp: authoredMcpRegistrar({
      store,
      grants,
      connectionAuthorityHolds: (authority, now) =>
        mcpInvocationAuthorityHolds(deps.db, authority, now),
      ...(deps.now ? { now: deps.now } : {}),
    }),
  };
}
