// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Who an MCP call may act as in the authored module, decided from the
 * trusted call context and the owner's grants only — never from tool input.
 *
 * The access is the intersection of every party to the call:
 *
 *   - the connection: a grant naming the connection's principal and no agent;
 *   - on a connection bound to an agent host, the verified calling agent: a
 *     grant naming that principal and the agent's issuer, person and id;
 *   - every agent that asked it, as the host recorded them: each needs its
 *     own such grant. The record is not proof, so it can only narrow.
 *
 * Several live grants for one party add up; the parties then intersect, per
 * namespace and per operation. A party with no live grant leaves nothing.
 * A call through a bound connection that carries no host identity gets no
 * access; only its tool list is computed, for discovery.
 */

import {
  AUTHORED_OPERATIONS,
  isAuthoredWriteOperation,
  type AuthoredAgentSubject,
  type AuthoredGrant,
  type AuthoredGrantsSnapshot,
  type AuthoredOperation,
} from "./grants.js";
import type { AuthoredActor } from "../index.js";

export type AuthoredMcpCaller =
  | { kind: "connection"; principalId: string }
  | {
      kind: "host-agent";
      principalId: string;
      agent: AuthoredAgentSubject;
      /** The agents that asked the caller, as the host recorded them. */
      delegators: readonly string[];
    }
  | { kind: "unidentified"; principalId: string };

/** Namespace → the operations allowed in it. */
type AuthoredAccessMap = ReadonlyMap<string, ReadonlySet<AuthoredOperation>>;

export interface AuthoredAccess {
  /** The actor id the store sees, which also scopes its request ids. */
  readonly actorId: string;
  /** What the call may do. Empty for an unidentified call. */
  readonly allowed: AuthoredAccessMap;
  /** The operations to list as tools; for an unidentified call, what it could do once identified. */
  readonly discoverable: ReadonlySet<AuthoredOperation>;
  /** `discoverable` per namespace, for a tool that needs several operations in one namespace. */
  readonly discoverableIn: AuthoredAccessMap;
  /** The grants that contributed, for audit. */
  readonly grantIds: readonly string[];
}

export function resolveAuthoredAccess(
  snapshot: AuthoredGrantsSnapshot,
  caller: AuthoredMcpCaller,
  now: number,
): AuthoredAccess {
  const actorId = authoredActorId(caller);
  const empty: AuthoredAccess = {
    actorId,
    allowed: new Map(),
    discoverable: new Set(),
    discoverableIn: new Map(),
    grantIds: [],
  };
  if (!snapshot.ok) return empty;
  const live = snapshot.grants.filter(
    (grant) =>
      !grant.revoked &&
      (grant.expiresAt === undefined || grant.expiresAt > now) &&
      grant.principalId === caller.principalId,
  );
  const connection = live.filter((grant) => grant.agent === undefined);
  if (connection.length === 0) return empty;

  if (caller.kind === "unidentified") {
    const anyAgent = live.filter((grant) => grant.agent !== undefined);
    const possible = intersect([union(connection), union(anyAgent)]);
    return { ...empty, discoverable: operationsOf(possible), discoverableIn: possible };
  }

  const parties: AuthoredGrant[][] = [connection];
  if (caller.kind === "host-agent") {
    const agents = [caller.agent.agent, ...caller.delegators].map((agent) =>
      agent.trim().toLowerCase(),
    );
    for (const agent of agents) {
      const grants = live.filter(
        (grant) =>
          grant.agent !== undefined &&
          grant.agent.issuer === caller.agent.issuer &&
          grant.agent.person === caller.agent.person.trim().toLowerCase() &&
          grant.agent.agent === agent,
      );
      if (grants.length === 0) return empty;
      parties.push(grants);
    }
  }
  const allowed = intersect(parties.map(union));
  return {
    actorId,
    allowed,
    discoverable: operationsOf(allowed),
    discoverableIn: allowed,
    grantIds: [...new Set(parties.flat().map((grant) => grant.id))].sort(),
  };
}

/** The namespaces an operation is allowed in, sorted. */
export function namespacesFor(access: AuthoredAccess, op: AuthoredOperation): string[] {
  const namespaces: string[] = [];
  for (const [namespace, operations] of access.allowed) {
    if (operations.has(op)) namespaces.push(namespace);
  }
  return namespaces.sort();
}

/** The namespaces in which every one of `ops` is allowed, sorted. */
export function namespacesForAll(
  map: AuthoredAccessMap,
  ops: readonly AuthoredOperation[],
): string[] {
  const namespaces: string[] = [];
  for (const [namespace, operations] of map) {
    if (ops.every((op) => operations.has(op))) namespaces.push(namespace);
  }
  return namespaces.sort();
}

export function allows(access: AuthoredAccess, op: AuthoredOperation, namespace: string): boolean {
  return access.allowed.get(namespace)?.has(op) === true;
}

/**
 * The store actor for one operation: never the owner, only the namespaces
 * this operation is allowed in, and write only for a write operation. The
 * store's own checks then hold the call to exactly what the grant allows.
 */
export function actorFor(access: AuthoredAccess, op: AuthoredOperation): AuthoredActor {
  return {
    id: access.actorId,
    owner: false,
    namespaces: namespacesFor(access, op),
    write: isAuthoredWriteOperation(op),
  };
}

function authoredActorId(caller: AuthoredMcpCaller): string {
  if (caller.kind !== "host-agent") return `mcp:${caller.principalId}`;
  const { issuer, person, agent } = caller.agent;
  return `mcp:${caller.principalId}:${agent.trim().toLowerCase()}:${person.trim().toLowerCase()}:${issuer}`;
}

function union(grants: readonly AuthoredGrant[]): Map<string, Set<AuthoredOperation>> {
  const map = new Map<string, Set<AuthoredOperation>>();
  for (const grant of grants) {
    for (const namespace of grant.namespaces) {
      const operations = map.get(namespace) ?? new Set<AuthoredOperation>();
      for (const op of grant.operations) operations.add(op);
      map.set(namespace, operations);
    }
  }
  return map;
}

function intersect(maps: readonly AuthoredAccessMap[]): Map<string, Set<AuthoredOperation>> {
  const result = new Map<string, Set<AuthoredOperation>>();
  const [first, ...rest] = maps;
  if (!first) return result;
  for (const [namespace, operations] of first) {
    const common = new Set(
      [...operations].filter((op) => rest.every((map) => map.get(namespace)?.has(op) === true)),
    );
    if (common.size > 0) result.set(namespace, common);
  }
  return result;
}

function operationsOf(map: AuthoredAccessMap): Set<AuthoredOperation> {
  const operations = new Set<AuthoredOperation>();
  for (const ops of map.values()) for (const op of ops) operations.add(op);
  return new Set(AUTHORED_OPERATIONS.filter((op) => operations.has(op)));
}
