// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The writer's `authored.command` against a real database: the access ledger
 * the connection's authority lives in, the owner's grants file on disk, and
 * the store's own tables. A revocation of either refuses the write inside its
 * transaction and leaves every authored table as it was.
 */

import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { runSchemaSetup } from "../../data/schema.js";
import { counts } from "../tests/helpers.js";
import { applyAuthoredWrite, type AuthoredWriteAuthority } from "./writer.js";
import { AUTHORED_GRANTS_FILE, type AuthoredWriteOperation } from "./grants.js";
import { isAuthoredAccessChanged } from "./errors.js";
import type { AuthoredActor, AuthoredCommand } from "../domain/types.js";

const NOW = Date.now();
const OWNER: AuthoredActor = { id: "owner", owner: true, namespaces: [], write: true };
const AGENT: AuthoredActor = {
  id: "mcp:principal-1",
  owner: false,
  namespaces: ["research"],
  write: true,
};

let db: Database.Database;
let dir: string;

beforeEach(() => {
  vi.stubEnv("OMNESIS_AUTHORED", "1");
  dir = mkdtempSync(join(tmpdir(), "omnesis-authored-writer-"));
  db = new Database(join(dir, "gateway.db"));
  db.pragma("foreign_keys = ON");
  runSchemaSetup(db);
  seedActiveAuthority();
  writeGrants();
});

afterEach(() => {
  vi.unstubAllEnvs();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One live Direct connection on the access ledger, as the portal leaves it. */
function seedActiveAuthority(): void {
  db.exec(`
    INSERT INTO access_principals (id, name, kind, created_at, updated_at)
    VALUES ('principal-1', 'Fictional principal', 'interactive', ${NOW - 10_000}, ${NOW - 10_000});
    INSERT INTO access_grants (id, principal_id, name, created_at, updated_at)
    VALUES ('grant-1', 'principal-1', 'Fictional grant', ${NOW - 10_000}, ${NOW - 10_000});
    INSERT INTO access_grant_capabilities
      (grant_id, capability, source_mode, source_ids, release_mode, policy_family_id)
    VALUES ('grant-1', 'direct', 'all', '[]', NULL, NULL);
    INSERT INTO principal_credentials
      (id, grant_id, oauth_client_id, kind, status, label, created_at)
    VALUES ('credential-1', 'grant-1', 'client-1', 'interactive', 'active', 'Fictional client', ${NOW - 10_000});
    INSERT INTO oauth_access_tokens
      (id, credential_id, token_hash, audience, scope, grant_revision, created_at, expires_at)
    VALUES ('access-1', 'credential-1', 'fictional-hash', 'https://gateway.example/mcp',
      'omnesis:access', 1, ${NOW - 5_000}, ${NOW + 600_000});
  `);
}

function writeGrants(
  overrides: {
    namespaces?: string[];
    operations?: string[];
    revoked?: boolean;
    expiresAt?: number;
  } = {},
): void {
  const path = join(dir, AUTHORED_GRANTS_FILE);
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      grants: [
        {
          id: "g",
          principalId: "principal-1",
          namespaces: ["research"],
          operations: ["get", "create", "patch"],
          revoked: false,
          ...overrides,
        },
      ],
    }),
  );
  chmodSync(path, 0o600);
}

function authority(operation: AuthoredWriteOperation): AuthoredWriteAuthority {
  return {
    configDir: dir,
    operation,
    caller: { kind: "connection", principalId: "principal-1" },
    connection: {
      accessTokenId: "access-1",
      principalId: "principal-1",
      grantId: "grant-1",
      grantRevision: 1,
      credentialId: "credential-1",
      oauthClientId: "client-1",
      capability: "direct",
    },
  };
}

function create(slug = "field-notes"): AuthoredCommand {
  return {
    op: "create",
    requestId: randomUUID(),
    namespace: "research",
    slug,
    title: "Field notes",
    markdown: "Synthetic body.",
  };
}

/**
 * The same database, except that a write transaction first waits for the
 * write lock, as it does behind other writes in the writer's queue, and the
 * synthetic clock moves on while it waits.
 */
function waitingForTheLock(target: Database.Database, wait: () => void): Database.Database {
  return new Proxy(target, {
    get(db, key) {
      if (key === "transaction") {
        return (fn: (...args: unknown[]) => unknown) => {
          const transaction = db.transaction(fn);
          return Object.assign((...args: unknown[]) => transaction(...args), {
            immediate: (...args: unknown[]) => {
              wait();
              return transaction.immediate(...args);
            },
          });
        };
      }
      const value: unknown = Reflect.get(db, key, db);
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
}

function refusal(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the writer to refuse");
}

describe("an agent's authored write in the writer", () => {
  test("commits while the connection and its authored grant hold", () => {
    const result = applyAuthoredWrite(db, AGENT, create(), authority("create"));
    expect(result).toMatchObject({ replayed: false, page: { namespace: "research", revision: 1 } });
    expect(counts(db)).toMatchObject({ pages: 1, revisions: 1, receipts: 1 });
  });

  test.each([
    ["its access token is revoked", `UPDATE oauth_access_tokens SET revoked_at = ${NOW}`],
    ["its credential is revoked", `UPDATE principal_credentials SET revoked_at = ${NOW}`],
    ["its access grant is revised", "UPDATE access_grants SET revision = revision + 1"],
    ["its Direct rule is removed", "DELETE FROM access_grant_capabilities"],
  ])("is refused, and writes nothing, once %s", (_label, revoke) => {
    db.exec(revoke);
    const before = counts(db);
    const error = refusal(() => applyAuthoredWrite(db, AGENT, create(), authority("create")));
    expect(isAuthoredAccessChanged(error)).toBe(true);
    expect(counts(db)).toEqual(before);
  });

  test.each([
    ["revoked", { revoked: true }],
    ["narrowed to another namespace", { namespaces: ["elsewhere"] }],
    ["stripped of the operation", { operations: ["get"] }],
  ])("is refused, and writes nothing, once the authored grant is %s", (_label, change) => {
    const page = applyAuthoredWrite(db, AGENT, create(), authority("create")).page;
    writeGrants(change);
    const before = counts(db);
    const error = refusal(() =>
      applyAuthoredWrite(
        db,
        AGENT,
        { op: "patch", requestId: randomUUID(), id: page.id, expectedRevision: 1, title: "Late" },
        authority("patch"),
      ),
    );
    expect(isAuthoredAccessChanged(error)).toBe(true);
    expect(counts(db)).toEqual(before);
  });

  test("refuses to replay an earlier write once the authority is gone", () => {
    const command = create();
    applyAuthoredWrite(db, AGENT, command, authority("create"));
    db.exec(`UPDATE oauth_access_tokens SET revoked_at = ${NOW}`);
    const error = refusal(() => applyAuthoredWrite(db, AGENT, command, authority("create")));
    expect(isAuthoredAccessChanged(error)).toBe(true);
  });

  test("refuses when the grants file can no longer be trusted", () => {
    chmodSync(join(dir, AUTHORED_GRANTS_FILE), 0o666);
    const error = refusal(() => applyAuthoredWrite(db, AGENT, create(), authority("create")));
    expect(isAuthoredAccessChanged(error)).toBe(true);
    expect(counts(db).pages).toBe(0);
  });

  test("holds the actor and the command to the authority they came with", () => {
    // Another actor id than the caller resolves to.
    const impostor = { ...AGENT, id: "mcp:someone-else" };
    expect(
      isAuthoredAccessChanged(
        refusal(() => applyAuthoredWrite(db, impostor, create(), authority("create"))),
      ),
    ).toBe(true);
    // An agent write never acts as the owner.
    expect(
      isAuthoredAccessChanged(
        refusal(() => applyAuthoredWrite(db, OWNER, create(), authority("create"))),
      ),
    ).toBe(true);
    // A command other than the operation authorized.
    expect(
      isAuthoredAccessChanged(
        refusal(() => applyAuthoredWrite(db, AGENT, create(), authority("patch"))),
      ),
    ).toBe(true);
    expect(counts(db).pages).toBe(0);
  });

  test("checks a grant's expiry at the time the write gets the lock, not when it was asked", () => {
    let clock = NOW;
    writeGrants({ expiresAt: NOW + 1_000 });
    // Asked while the grant holds; it expires while the write waits for the lock.
    const waiting = waitingForTheLock(db, () => (clock = NOW + 2_000));
    const before = counts(db);
    const error = refusal(() =>
      applyAuthoredWrite(waiting, AGENT, create(), authority("create"), () => clock),
    );
    expect(isAuthoredAccessChanged(error)).toBe(true);
    expect(counts(db)).toEqual(before);

    // A wait that ends before the expiry commits, stamped with the time under the lock.
    clock = NOW;
    const brief = waitingForTheLock(db, () => (clock = NOW + 500));
    const result = applyAuthoredWrite(brief, AGENT, create(), authority("create"), () => clock);
    expect(result.page).toMatchObject({ revision: 1, createdAt: NOW + 500, updatedAt: NOW + 500 });
  });

  test("leaves the owner's write, which carries no authority, to the store alone", () => {
    db.exec(`UPDATE oauth_access_tokens SET revoked_at = ${NOW}`);
    writeGrants({ revoked: true });
    expect(applyAuthoredWrite(db, OWNER, create()).replayed).toBe(false);
  });
});
