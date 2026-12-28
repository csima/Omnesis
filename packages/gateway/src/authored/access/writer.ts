// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * An agent's authored write, checked again inside the writer transaction.
 *
 * The gateway thread decides what an MCP call may do before it asks for a
 * write, but a token, a level or an authored grant can be revoked while the
 * write waits in the writer's queue. So the command carries the call's
 * authority with it, and the writer asks both questions again under the write
 * lock, after it knows the namespace the command touches and before anything
 * is written:
 *
 *   - the connection's own authority, as the access ledger fences a release
 *     (`mcpInvocationAuthorityHolds`): the live token at its grant revision,
 *     the Direct rule, and on a bound connection the host agent's grants;
 *   - the owner's authored grants, read again from the file, for this
 *     operation in this namespace, for every party to the call.
 *
 * Either failing refuses the write with `AUTHORED_ACCESS_CHANGED`, a replay of
 * an earlier write included, and nothing is written. The owner's portal
 * writes carry no authority and are not affected.
 */

import { mcpInvocationAuthorityHolds } from "../../access/store-audit.js";
import { authoredEnabled } from "../flag.js";
import { applyAuthoredCommand, type AuthoredCommandAuthorizer } from "../store/commands.js";
import { allows, resolveAuthoredAccess, type AuthoredMcpCaller } from "./authority.js";
import { AuthoredAccessChangedError } from "./errors.js";
import {
  AuthoredGrantsFile,
  type AuthoredGrantSource,
  type AuthoredWriteOperation,
} from "./grants.js";
import type { McpToolInvocationAuditInput } from "../../access/types.js";
import type { Db } from "../../data/types.js";
import type { AuthoredActor, AuthoredCommand, AuthoredWriteResult } from "../domain/types.js";

/** The connection's identity on the access ledger, as the ledger checks it. */
export type AuthoredConnectionAuthority = Pick<
  McpToolInvocationAuditInput,
  | "accessTokenId"
  | "capability"
  | "credentialId"
  | "grantId"
  | "grantRevision"
  | "hostCaller"
  | "oauthClientId"
  | "principalId"
>;

/** What an MCP call hands the writer with its command. */
export interface AuthoredAgentWrite {
  connection: AuthoredConnectionAuthority;
  caller: AuthoredMcpCaller;
  operation: AuthoredWriteOperation;
}

/** The same, with where the writer reads the owner's grants. */
export interface AuthoredWriteAuthority extends AuthoredAgentWrite {
  configDir: string;
}

export interface AuthoredWriteChecks {
  grants: AuthoredGrantSource;
  connectionAuthorityHolds(connection: AuthoredConnectionAuthority, now: number): boolean;
  now: number;
}

/**
 * The check the writer runs for one agent write. It also holds the actor and
 * the command to the authority: an agent write never acts as the owner, its
 * actor is the one its caller resolves to, and it does only the operation it
 * was authorized for.
 */
export function authoredWriteAuthorizer(
  actor: AuthoredActor,
  command: AuthoredCommand,
  write: AuthoredAgentWrite,
  checks: AuthoredWriteChecks,
): AuthoredCommandAuthorizer {
  return (namespace) => {
    if (actor.owner || command.op !== write.operation) {
      throw new AuthoredAccessChangedError("the write does not match its authority");
    }
    if (!checks.connectionAuthorityHolds(write.connection, checks.now)) {
      throw new AuthoredAccessChangedError("the connection's authority no longer holds");
    }
    const access = resolveAuthoredAccess(checks.grants.load(), write.caller, checks.now);
    if (access.actorId !== actor.id || !allows(access, write.operation, namespace)) {
      throw new AuthoredAccessChangedError("the authored grant no longer allows this write");
    }
  };
}

/** One grants file per config dir, so a refusal is logged once, not on every write. */
const grantFiles = new Map<string, AuthoredGrantsFile>();

function grantsFileFor(configDir: string): AuthoredGrantsFile {
  let file = grantFiles.get(configDir);
  if (!file) {
    file = new AuthoredGrantsFile(configDir);
    grantFiles.set(configDir, file);
  }
  return file;
}

/** The writer's `authored.command`: the store's command, fenced by an agent's authority. */
export function applyAuthoredWrite(
  db: Db,
  actor: AuthoredActor,
  command: AuthoredCommand,
  authority?: AuthoredWriteAuthority,
  now: () => number = Date.now,
): AuthoredWriteResult {
  // Asked when the check runs, under the write lock, not when the task began.
  const authorize =
    authority &&
    ((namespace: string) =>
      authoredWriteAuthorizer(actor, command, authority, {
        grants: grantsFileFor(authority.configDir),
        connectionAuthorityHolds: (connection, when) =>
          mcpInvocationAuthorityHolds(db, connection, when),
        now: now(),
      })(namespace));
  return applyAuthoredCommand(db, actor, command, authoredEnabled(), now, authorize);
}
