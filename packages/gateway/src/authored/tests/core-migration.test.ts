// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEYED_MIGRATIONS } from "../../data/keyed-migrations.js";
import { runMigrations } from "../../data/migrations.js";
import { runSchemaSetup } from "../../data/schema.js";
import { AuthoredError, rehydrateAuthoredError } from "../domain/errors.js";
import { authoredEnabled } from "../flag.js";
import { createAuthoredCoreTables } from "../store/migrations.js";
import { directAuthoredGate } from "../store/gate.js";

let db: Database.Database;
beforeEach(() => {
  db = new Database(":memory:");
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
});

const TABLES = [
  "authored_edges",
  "authored_events",
  "authored_pages",
  "authored_recall_digests",
  "authored_recall_proposals",
  "authored_recall_settings",
  "authored_receipts",
  "authored_revisions",
];

function authoredTables(): string[] {
  return db
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'authored\\_%' ESCAPE '\\' ORDER BY name",
    )
    .all()
    .map((r) => r.name);
}

describe("authored flag", () => {
  it("is off unless the boot environment says 1", () => {
    expect(authoredEnabled({})).toBe(false);
    expect(authoredEnabled({ OMNESIS_AUTHORED: "0" })).toBe(false);
    expect(authoredEnabled({ OMNESIS_AUTHORED: "true" })).toBe(false);
    expect(authoredEnabled({ OMNESIS_AUTHORED: "1" })).toBe(true);
  });
});

describe("authored core migration", () => {
  it("is registered once, keyed, after the upstream keys, without touching cursors", () => {
    const keys = KEYED_MIGRATIONS.map((m) => m.key);
    expect(keys.filter((k) => k === "2026-12-27-csima-authored-core")).toHaveLength(1);
    expect(new Set(keys).size).toBe(keys.length);
    const authored = KEYED_MIGRATIONS.filter((m) => m.key.includes("-csima-authored-"));
    expect(authored.length).toBeGreaterThan(0);
    for (const m of authored) expect(m.invalidatesSourceCursors).toBe(false);
    expect(authored.find((m) => m.key === "2026-12-27-csima-authored-core")?.up).toBe(
      createAuthoredCoreTables,
    );
  });

  it("creates the isolated tables on a fresh schema and records the key", () => {
    runSchemaSetup(db);
    runMigrations(db);
    expect(authoredTables()).toEqual(TABLES);
    const applied = db
      .prepare<[], { key: string }>("SELECT key FROM applied_migrations")
      .all()
      .map((r) => r.key);
    expect(applied).toContain("2026-12-27-csima-authored-core");
  });

  it("is idempotent and leaves rows alone on a second run", () => {
    runSchemaSetup(db);
    db.prepare(
      "INSERT INTO authored_pages (id, namespace, slug, title, markdown, revision, archived, created_at, updated_at) VALUES ('p','n','s','t','m',1,0,1,1)",
    ).run();
    createAuthoredCoreTables(db);
    runSchemaSetup(db);
    expect(authoredTables()).toEqual(TABLES);
    expect(db.prepare("SELECT COUNT(*) AS n FROM authored_pages").get()).toEqual({ n: 1 });
  });

  it("indexes pages by namespace and slug once, through the unique constraint", () => {
    runSchemaSetup(db);
    db.exec("CREATE INDEX idx_authored_pages_namespace ON authored_pages(namespace, slug)");
    createAuthoredCoreTables(db);
    const indexes = db
      .prepare<[], { name: string; unique: number }>("PRAGMA index_list(authored_pages)")
      .all();
    expect(indexes.map((i) => i.name)).not.toContain("idx_authored_pages_namespace");
    // The records migration's (kind, occurred_on) index is the only other one.
    const others = indexes.filter((i) => i.name !== "idx_authored_pages_kind");
    expect(others.every((i) => i.unique === 1)).toBe(true);
    const plan = (sql: string) =>
      db
        .prepare<[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((r) => r.detail)
        .join("\n");
    const slugLookup = plan("SELECT id FROM authored_pages WHERE namespace = 'n' AND slug = 's'");
    expect(slugLookup).toMatch(/USING INDEX sqlite_autoindex_authored_pages_\d/);
    const listing = plan(
      "SELECT id FROM authored_pages WHERE namespace = 'n' ORDER BY namespace, slug",
    );
    expect(listing).toMatch(/sqlite_autoindex_authored_pages_\d/);
    expect(listing).not.toMatch(/TEMP B-TREE/);
  });

  it("keeps revisions immutable", () => {
    runSchemaSetup(db);
    db.prepare(
      "INSERT INTO authored_pages (id, namespace, slug, title, markdown, revision, archived, created_at, updated_at) VALUES ('p','n','s','t','m',1,0,1,1)",
    ).run();
    db.prepare(
      "INSERT INTO authored_revisions (page_id, revision, op, title, markdown, archived, actor_id, request_id, digest, created_at) VALUES ('p',1,'create','t','m',0,'a','r','d',1)",
    ).run();
    expect(() => db.prepare("UPDATE authored_revisions SET title = 'x'").run()).toThrow(
      /immutable/,
    );
    expect(() => db.prepare("DELETE FROM authored_revisions").run()).toThrow(/immutable/);
  });

  it("does not disturb existing tables", () => {
    runSchemaSetup(db);
    const before = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE name NOT LIKE 'authored\\_%' ESCAPE '\\' AND name NOT LIKE 'idx_authored%' AND name NOT LIKE 'sqlite_%'",
      )
      .all().length;
    expect(before).toBeGreaterThan(20);
  });
});

describe("authored write gate (default off)", () => {
  it("refuses with a stable public code while disabled", async () => {
    runSchemaSetup(db);
    vi.stubEnv("OMNESIS_AUTHORED", "");
    const gate = directAuthoredGate(db);
    const actor = { id: "o", owner: true, namespaces: [], write: true };
    await expect(gate.writeAuthored(actor, { op: "create", requestId: "r" })).rejects.toMatchObject(
      { code: "AUTHORED_FORBIDDEN" },
    );
    expect(db.prepare("SELECT COUNT(*) AS n FROM authored_pages").get()).toEqual({ n: 0 });
  });

  it("rehydrates a code kept only in the message or only as a property", () => {
    const viaMessage = rehydrateAuthoredError(new Error("AUTHORED_CONFLICT: stale"));
    expect(viaMessage).toBeInstanceOf(AuthoredError);
    expect(viaMessage?.code).toBe("AUTHORED_CONFLICT");
    const viaCode = rehydrateAuthoredError(
      Object.assign(new Error("stale"), { code: "AUTHORED_NOT_FOUND" }),
    );
    expect(viaCode?.code).toBe("AUTHORED_NOT_FOUND");
    expect(rehydrateAuthoredError(new Error("boom"))).toBeUndefined();
  });
});
