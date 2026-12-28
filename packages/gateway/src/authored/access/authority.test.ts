// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { describe, expect, it } from "vitest";

import {
  actorFor,
  namespacesForAll,
  resolveAuthoredAccess,
  type AuthoredMcpCaller,
} from "./authority.js";
import type { AuthoredGrant, AuthoredGrantsSnapshot } from "./grants.js";

const NOW = 1_800_000_000_000;
const PRINCIPAL = "principal-fictional";
const HOST = { issuer: "https://host.example.com", person: "maya.reeves@example.com" };

function grant(partial: Partial<AuthoredGrant> & Pick<AuthoredGrant, "id">): AuthoredGrant {
  return {
    principalId: PRINCIPAL,
    namespaces: ["research"],
    operations: ["get", "list"],
    revoked: false,
    ...partial,
  };
}

function snapshot(...grants: AuthoredGrant[]): AuthoredGrantsSnapshot {
  return { ok: true, grants };
}

function agent(id: string) {
  return { ...HOST, agent: id };
}

const connection: AuthoredMcpCaller = { kind: "connection", principalId: PRINCIPAL };

function hostAgent(id: string, delegators: string[] = []): AuthoredMcpCaller {
  return { kind: "host-agent", principalId: PRINCIPAL, agent: agent(id), delegators };
}

function plain(access: ReturnType<typeof resolveAuthoredAccess>) {
  return Object.fromEntries([...access.allowed].map(([ns, ops]) => [ns, [...ops].sort()]));
}

describe("authored access resolution", () => {
  it("gives nothing without a grant file, or without a grant for the connection", () => {
    expect(plain(resolveAuthoredAccess({ ok: false, reason: "missing" }, connection, NOW))).toEqual(
      {},
    );
    expect(
      plain(
        resolveAuthoredAccess(
          snapshot(grant({ id: "other", principalId: "another-principal" })),
          connection,
          NOW,
        ),
      ),
    ).toEqual({});
  });

  it("ignores revoked and expired grants", () => {
    const access = resolveAuthoredAccess(
      snapshot(
        grant({ id: "revoked", revoked: true, operations: ["create"] }),
        grant({ id: "expired", expiresAt: NOW, operations: ["patch"] }),
        grant({ id: "live", expiresAt: NOW + 1 }),
      ),
      connection,
      NOW,
    );
    expect(plain(access)).toEqual({ research: ["get", "list"] });
    expect(access.grantIds).toEqual(["live"]);
  });

  it("adds up an unbound connection's grants, and never uses agent grants for it", () => {
    const access = resolveAuthoredAccess(
      snapshot(
        grant({ id: "a" }),
        grant({ id: "b", namespaces: ["drafts"], operations: ["create"] }),
        grant({ id: "agent", agent: agent("instance:agent-one"), operations: ["patch"] }),
      ),
      connection,
      NOW,
    );
    expect(plain(access)).toEqual({ research: ["get", "list"], drafts: ["create"] });
    expect(actorFor(access, "create")).toEqual({
      id: `mcp:${PRINCIPAL}`,
      owner: false,
      namespaces: ["drafts"],
      write: true,
    });
    expect(actorFor(access, "get")).toMatchObject({ namespaces: ["research"], write: false });
  });

  it("intersects a verified agent's grants with the connection's", () => {
    const grants = snapshot(
      grant({ id: "conn", namespaces: ["research", "drafts"], operations: ["get", "create"] }),
      grant({
        id: "agent",
        agent: agent("instance:agent-one"),
        namespaces: ["research", "private"],
        operations: ["get", "create", "patch"],
      }),
    );
    expect(plain(resolveAuthoredAccess(grants, hostAgent("instance:agent-one"), NOW))).toEqual({
      research: ["create", "get"],
    });
    // A connection grant alone never reaches a bound call.
    expect(plain(resolveAuthoredAccess(grants, hostAgent("instance:agent-two"), NOW))).toEqual({});
  });

  it("matches the agent's issuer and person exactly", () => {
    const grants = snapshot(
      grant({ id: "conn" }),
      grant({
        id: "agent",
        agent: { ...agent("instance:agent-one"), person: "jamie@example.com" },
      }),
    );
    expect(plain(resolveAuthoredAccess(grants, hostAgent("instance:agent-one"), NOW))).toEqual({});
    const otherIssuer = snapshot(
      grant({ id: "conn" }),
      grant({
        id: "agent",
        agent: { ...agent("instance:agent-one"), issuer: "https://other.example.com" },
      }),
    );
    expect(plain(resolveAuthoredAccess(otherIssuer, hostAgent("instance:agent-one"), NOW))).toEqual(
      {},
    );
  });

  it("narrows a delegated call to every delegator's grant", () => {
    const grants = snapshot(
      grant({ id: "conn", operations: ["get", "list", "create", "patch"] }),
      grant({
        id: "worker",
        agent: agent("instance:worker"),
        operations: ["get", "list", "create", "patch"],
      }),
      grant({ id: "lead", agent: agent("instance:lead"), operations: ["get", "patch"] }),
    );
    const delegated = resolveAuthoredAccess(
      grants,
      hostAgent("instance:worker", ["instance:lead"]),
      NOW,
    );
    expect(plain(delegated)).toEqual({ research: ["get", "patch"] });
    expect(delegated.grantIds).toEqual(["conn", "lead", "worker"]);
    // A delegator without its own grant leaves nothing.
    expect(
      plain(
        resolveAuthoredAccess(grants, hostAgent("instance:worker", ["instance:stranger"]), NOW),
      ),
    ).toEqual({});
  });

  it("lets an unidentified bound call discover tools but never act", () => {
    const access = resolveAuthoredAccess(
      snapshot(
        grant({ id: "conn", operations: ["get", "list", "create"] }),
        grant({ id: "agent", agent: agent("instance:agent-one"), operations: ["get", "patch"] }),
      ),
      { kind: "unidentified", principalId: PRINCIPAL },
      NOW,
    );
    expect(plain(access)).toEqual({});
    expect([...access.discoverable]).toEqual(["get"]);
    expect(namespacesForAll(access.discoverableIn, ["get"])).toEqual(["research"]);
    expect(namespacesForAll(access.discoverableIn, ["list", "get"])).toEqual([]);
  });

  it("names the namespaces where several operations are allowed together", () => {
    const access = resolveAuthoredAccess(
      snapshot(
        grant({ id: "both", namespaces: ["research"], operations: ["list", "get"] }),
        grant({ id: "get", namespaces: ["archive"], operations: ["get"] }),
        grant({ id: "list", namespaces: ["drafts"], operations: ["list"] }),
      ),
      connection,
      NOW,
    );
    expect(namespacesForAll(access.allowed, ["list", "get"])).toEqual(["research"]);
    expect(namespacesForAll(access.discoverableIn, ["list", "get"])).toEqual(["research"]);
    expect(namespacesForAll(access.allowed, ["get"])).toEqual(["archive", "research"]);
  });

  it("scopes the actor id to the verified agent", () => {
    const access = resolveAuthoredAccess(
      snapshot(grant({ id: "conn" }), grant({ id: "agent", agent: agent("instance:agent-one") })),
      hostAgent("instance:agent-one"),
      NOW,
    );
    expect(access.actorId).toBe(
      `mcp:${PRINCIPAL}:instance:agent-one:maya.reeves@example.com:https://host.example.com`,
    );
  });
});
