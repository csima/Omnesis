// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import {
  createAccessLevel,
  defaultAuthorizationScope,
  setHostIdentityBinding,
} from "../access/store.js";
import { authorizeInteractiveAccess } from "../access/test-utils.js";
import { createDatabase } from "../db.js";
import { FORK_LINEAGES, rewindForkLineage, type ForkLineage } from "./fork-lineage.js";
import { KEYED_MIGRATIONS } from "./keyed-migrations.js";
import { MIGRATIONS } from "./migrations.js";
import {
  KEYED_SCHEMA_VERSION,
  LATEST_SCHEMA_VERSION,
  LEGACY_SCHEMA_HEAD,
} from "./schema-version.js";
import type { Db } from "./types.js";

const paths: string[] = [];

function fresh(): { db: Db; path: string } {
  const path = `/tmp/omnesis-test-${randomUUID()}.db`;
  paths.push(path);
  return { db: createDatabase(path), path };
}

const lineageAt = (base: number): ForkLineage =>
  FORK_LINEAGES.find((lineage) => lineage.base === base)!;

/** Back to a database from before keyed migrations: no applied keys, no cursor key stamps. */
function withoutKeyedMigrations(db: Db): void {
  db.exec("DROP TABLE applied_migrations");
  db.exec("ALTER TABLE sync_state DROP COLUMN cursor_compat_keys");
}

/** Rewrite a head database's history to what the fork recorded at `through`. */
function asFork(db: Db, lineage: ForkLineage, through: number): void {
  withoutKeyedMigrations(db);
  db.prepare("DELETE FROM schema_migrations WHERE version > ?").run(lineage.base);
  const insert = db.prepare(
    "INSERT INTO schema_migrations (version, description, run_at, duration_ms) VALUES (?, ?, 0, 0)",
  );
  for (const m of lineage.migrations)
    if (m.version <= through) insert.run(m.version, m.description);
  db.exec(`PRAGMA user_version = ${through}`);
}

/** Rewrite a head database's history to what this build's chain recorded at `through`. */
function asThisChain(db: Db, through: number): void {
  withoutKeyedMigrations(db);
  db.prepare("DELETE FROM schema_migrations WHERE version > ?").run(through);
  db.exec(`PRAGMA user_version = ${through}`);
}

const history = (db: Db, after: number) =>
  db
    .prepare<[number], { version: number; description: string }>(
      "SELECT version, description FROM schema_migrations WHERE version > ? ORDER BY version",
    )
    .all(after);

const chainAfter = (after: number) =>
  MIGRATIONS.filter((m) => m.version > after).map((m) => ({
    version: m.version,
    description: m.description,
  }));

const userVersion = (db: Db) => db.pragma("user_version", { simple: true });

const appliedKeys = (db: Db) =>
  db
    .prepare<[], { key: string }>("SELECT key FROM applied_migrations ORDER BY rowid")
    .all()
    .map((row) => row.key);

const columnsOf = (db: Db, table: string) =>
  db
    .prepare<[string], { name: string }>("SELECT name FROM pragma_table_info(?)")
    .all(table)
    .map((row) => row.name);

/**
 * Take away what upstream's 214, 215 and 217 add, as on a database the fork
 * migrated to 215 without them: the device enrollment columns, the Lab
 * opt-ins and the revoked device keys.
 */
function withoutUpstreamSteps(db: Db): void {
  db.exec("DROP TABLE lab_features");
  db.exec("DROP TABLE revoked_device_keys");
  db.exec("DROP INDEX idx_devices_enrollment_public_key");
  const added: Record<string, string[]> = {
    devices: [
      "enrollment_sign_in_id",
      "enrollment_public_key",
      "enrollment_method",
      "enrollment_sign_in",
      "enrolled_at",
    ],
    device_pairings: [
      "enrollment_sign_in_id",
      "enrollment_public_key",
      "enrollment_method",
      "enrollment_sign_in",
    ],
  };
  for (const [table, columns] of Object.entries(added))
    for (const column of columns) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
}

/** A connection bound to an agent host, with a granted agent, a denied one and a default. */
function plantHostAgents(db: Db): { connection: string; level: string } {
  const level = createAccessLevel(db, {
    name: "Fictional reader",
    rules: [{ capability: "direct", sources: { mode: "all", sourceIds: [] } }],
    actorTokenId: "portal-token",
  });
  if (!level.ok) throw new Error(level.error);
  const connection = authorizeInteractiveAccess(db, {
    selection: {
      kind: "new-connection",
      name: "Fictional agent host",
      level: { kind: "existing", levelId: level.value.id, expectedLevelRevision: 1 },
    },
    resource: "https://omnesis.example.org/mcp",
    scope: defaultAuthorizationScope(),
  }).principalId;
  const bound = setHostIdentityBinding(db, {
    connectionId: connection,
    issuer: "https://agents.example.com",
    audience: "https://omnesis.example.org/mcp",
    actorTokenId: "portal-token",
  });
  if (!bound.ok) throw new Error(bound.error);
  const plant = db.prepare(
    `INSERT INTO access_host_agent_grants (id, principal_id, person, agent, level_id, created_at)
     VALUES (?, ?, 'maya@example.com', ?, ?, 1)`,
  );
  plant.run("grant-agent", connection, "instance:agent-a", level.value.id);
  plant.run("grant-denied", connection, "instance:agent-b", null);
  plant.run("grant-default", connection, "*", level.value.id);
  return { connection, level: level.value.id };
}

const hostAgents = (db: Db) => ({
  bindings: db
    .prepare("SELECT principal_id, issuer, audience FROM access_host_identity_bindings")
    .all(),
  grants: db
    .prepare(
      "SELECT id, principal_id, person, agent, level_id, revoked_at FROM access_host_agent_grants ORDER BY id",
    )
    .all(),
  auditEvents: db.prepare("SELECT count(*) AS n FROM access_audit_events").get(),
});

afterEach(() => {
  for (const path of paths.splice(0))
    for (const suffix of ["", "-wal", "-shm"])
      if (existsSync(path + suffix)) unlinkSync(path + suffix);
});

describe("rewindForkLineage", () => {
  test("leaves a database in keyed mode alone", () => {
    const { db } = fresh();
    const before = history(db, 0);
    const keys = appliedKeys(db);
    expect(LATEST_SCHEMA_VERSION).toBe(KEYED_SCHEMA_VERSION);
    expect(rewindForkLineage(db)).toBe(false);
    expect(userVersion(db)).toBe(KEYED_SCHEMA_VERSION);
    expect(history(db, 0)).toEqual(before);
    expect(appliedKeys(db)).toEqual(keys);
    db.close();
  });

  test("leaves a keyed database alone even when its history past a base reads as the fork's", () => {
    const { db } = fresh();
    const lineage = lineageAt(212);
    db.prepare("DELETE FROM schema_migrations WHERE version > ?").run(lineage.base);
    const insert = db.prepare(
      "INSERT INTO schema_migrations (version, description, run_at, duration_ms) VALUES (?, ?, 0, 0)",
    );
    for (const m of lineage.migrations) insert.run(m.version, m.description);
    const before = history(db, 0);
    expect(rewindForkLineage(db)).toBe(false);
    expect(userVersion(db)).toBe(KEYED_SCHEMA_VERSION);
    expect(history(db, 0)).toEqual(before);
    db.close();
  });

  test.each([207, 213, 214, 215, 222])(
    "leaves a database upstream migrated to v%i, inside or past the overlapping numbers, alone",
    (through) => {
      const { db } = fresh();
      asThisChain(db, through);
      const before = history(db, 0);
      expect(rewindForkLineage(db)).toBe(false);
      expect(userVersion(db)).toBe(through);
      expect(history(db, 0)).toEqual(before);
      db.close();
    },
  );

  test("leaves a database already carrying the fork's steps under their new numbers alone", () => {
    const { db } = fresh();
    asThisChain(db, 225);
    const before = history(db, 0);
    expect(before.slice(-3)).toEqual(
      lineageAt(212).migrations.map((m, i) => ({ version: 223 + i, description: m.description })),
    );
    expect(rewindForkLineage(db)).toBe(false);
    expect(userVersion(db)).toBe(225);
    expect(history(db, 0)).toEqual(before);
    db.close();
  });

  test("a numbered database at the fork's v225 opens without replaying and turns keyed", () => {
    const { db, path } = fresh();
    asThisChain(db, LEGACY_SCHEMA_HEAD);
    const before = history(db, 0);
    db.close();

    const reopened = createDatabase(path);
    expect(userVersion(reopened)).toBe(KEYED_SCHEMA_VERSION);
    expect(history(reopened, 0)).toEqual(before);
    expect(appliedKeys(reopened)).toEqual(KEYED_MIGRATIONS.map((m) => m.key));
    reopened.close();
  });

  describe.each(FORK_LINEAGES.map((lineage) => ({ lineage, base: lineage.base })))(
    "the fork's numbering past v$base",
    ({ lineage }) => {
      test.each(lineage.migrations.map((m) => m.version))(
        "rewinds a fork database at v%i, and opening it again brings it to the head",
        (through) => {
          const { db, path } = fresh();
          asFork(db, lineage, through);
          const shared = history(db, 0);
          expect(rewindForkLineage(db)).toBe(true);
          expect(userVersion(db)).toBe(lineage.base);
          expect(history(db, 0)).toEqual(shared.filter((row) => row.version <= lineage.base));
          db.close();

          const reopened = createDatabase(path);
          expect(userVersion(reopened)).toBe(LATEST_SCHEMA_VERSION);
          expect(history(reopened, lineage.base)).toEqual(chainAfter(lineage.base));
          expect(appliedKeys(reopened)).toEqual(KEYED_MIGRATIONS.map((m) => m.key));
          expect(rewindForkLineage(reopened)).toBe(false);
          reopened.close();
        },
      );

      test("rewinding twice changes nothing the second time", () => {
        const { db } = fresh();
        asFork(db, lineage, lineage.migrations.at(-1)!.version);
        expect(rewindForkLineage(db)).toBe(true);
        const rewound = history(db, 0);
        expect(rewindForkLineage(db)).toBe(false);
        expect(userVersion(db)).toBe(lineage.base);
        expect(history(db, 0)).toEqual(rewound);
        db.close();
      });
    },
  );

  test("a fork database at v215 gains upstream's steps and keeps its host agents", () => {
    const { db, path } = fresh();
    plantHostAgents(db);
    const planted = hostAgents(db);
    expect(planted.bindings).toHaveLength(1);
    expect(planted.grants).toHaveLength(3);
    withoutUpstreamSteps(db);
    asFork(db, lineageAt(212), 215);
    db.close();

    const upgraded = createDatabase(path);
    try {
      expect(userVersion(upgraded)).toBe(LATEST_SCHEMA_VERSION);
      expect(history(upgraded, 212)).toEqual(chainAfter(212));
      expect(upgraded.prepare("SELECT id FROM lab_features WHERE id = 'tasks'").all()).toEqual([
        { id: "tasks" },
      ]);
      expect(columnsOf(upgraded, "devices")).toEqual(
        expect.arrayContaining([
          "enrollment_public_key",
          "enrollment_method",
          "enrollment_sign_in",
          "enrolled_at",
          "enrollment_sign_in_id",
        ]),
      );
      expect(columnsOf(upgraded, "device_pairings")).toEqual(
        expect.arrayContaining(["enrollment_public_key", "enrollment_sign_in_id"]),
      );
      expect(columnsOf(upgraded, "revoked_device_keys")).toEqual(["public_key", "revoked_at"]);
      expect(hostAgents(upgraded)).toEqual(planted);
      expect(rewindForkLineage(upgraded)).toBe(false);
    } finally {
      upgraded.close();
    }
  });
});
