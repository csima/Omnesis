// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KEYED_MIGRATIONS } from "../../data/keyed-migrations.js";
import { runMigrations } from "../../data/migrations.js";
import { runSchemaSetup } from "../../data/schema.js";
import {
  addAuthoredRecordColumns,
  AUTHORED_MIGRATIONS,
  createAuthoredCoreTables,
  createAuthoredGraphTables,
} from "../store/migrations.js";
import { readAuthored } from "../store/repository.js";
import { OWNER, READER } from "./helpers.js";
import type { AuthoredPage } from "../domain/types.js";

const KEY = "2026-12-28-csima-authored-records";

/** A database as the graph migration left it, before typed records. */
let old: Database.Database;
beforeEach(() => {
  old = new Database(":memory:");
  createAuthoredCoreTables(old);
  createAuthoredGraphTables(old);
  old
    .prepare(
      "INSERT INTO authored_pages (id, namespace, slug, title, markdown, revision, archived, created_at, updated_at) VALUES ('a','decisions','a','Synthetic A','m',1,0,1,1), ('b','decisions','b','Synthetic B','m',1,0,1,1)",
    )
    .run();
  old
    .prepare(
      "INSERT INTO authored_edges (id, from_page_id, to_page_id, predicate, provenance, actor_id, request_id, created_at, updated_at) VALUES ('e','a','b','advises','{}','owner','r',1,1)",
    )
    .run();
});
afterEach(() => old.close());

const columns = (db: Database.Database, table: string) =>
  db
    .prepare<[], { name: string; type: string; notnull: number; dflt_value: string | null }>(
      `PRAGMA table_info(${table})`,
    )
    .all();

describe("authored records migration", () => {
  it("is registered once, after the graph migration, without touching cursors", () => {
    const keys = KEYED_MIGRATIONS.map((m) => m.key);
    expect(keys.filter((k) => k === KEY)).toHaveLength(1);
    expect(keys.indexOf(KEY)).toBeGreaterThan(keys.indexOf("2026-12-28-csima-authored-graph"));
    const migration = AUTHORED_MIGRATIONS.find((m) => m.key === KEY);
    expect(migration?.invalidatesSourceCursors).toBe(false);
    expect(migration?.up).toBe(addAuthoredRecordColumns);
  });

  it("applies on a fresh install and records the key", () => {
    const fresh = new Database(":memory:");
    runSchemaSetup(fresh);
    runMigrations(fresh);
    const applied = fresh
      .prepare<[], { key: string }>("SELECT key FROM applied_migrations")
      .all()
      .map((r) => r.key);
    expect(applied).toContain(KEY);
    fresh.close();
  });

  it("upgrades idempotently: legacy pages read as shared decisions, edges kept", () => {
    addAuthoredRecordColumns(old);
    addAuthoredRecordColumns(old);
    const pages = (readAuthored(old, OWNER, { op: "list" }, true) as { pages: AuthoredPage[] })
      .pages;
    expect(pages.map((p) => [p.id, p.kind, p.visibility, p.metadata])).toEqual([
      ["a", "decision", "shared", {}],
      ["b", "decision", "shared", {}],
    ]);
    expect(pages[0]).not.toHaveProperty("occurredOn");
    // Agents keep exactly the access they had.
    expect(
      (readAuthored(old, READER, { op: "list" }, true) as { pages: AuthoredPage[] }).pages,
    ).toHaveLength(2);
    expect(old.prepare("SELECT id, retired_at FROM authored_edges").all()).toEqual([
      { id: "e", retired_at: null },
    ]);
  });

  it("converges with a fresh install's columns, indexes and triggers", () => {
    addAuthoredRecordColumns(old);
    const fresh = new Database(":memory:");
    runSchemaSetup(fresh);
    for (const table of ["authored_pages", "authored_edges"])
      expect(columns(old, table)).toEqual(columns(fresh, table));
    const objects = (db: Database.Database) =>
      db
        .prepare<[], { type: string; name: string }>(
          "SELECT type, name FROM sqlite_master WHERE tbl_name IN ('authored_pages','authored_edges') AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all();
    expect(objects(old)).toEqual(objects(fresh));
    fresh.close();
  });

  it("refuses bad values at the storage layer", () => {
    addAuthoredRecordColumns(old);
    const insert = (cols: string, values: string) => () =>
      old
        .prepare(
          `INSERT INTO authored_pages (id, namespace, slug, title, markdown, revision, archived, created_at, updated_at, ${cols}) VALUES ('z','n','z','t','m',1,0,1,1, ${values})`,
        )
        .run();
    expect(insert("kind", "'Fact'")).toThrow(/CHECK/);
    expect(insert("kind", "''")).toThrow(/CHECK/);
    expect(insert("visibility", "'public'")).toThrow(/CHECK/);
    expect(insert("occurred_on", "'2026-02-30'")).toThrow(/CHECK/);
    expect(insert("occurred_on", "'2026-1-1'")).toThrow(/CHECK/);
    expect(insert("metadata", "'[]'")).toThrow(/CHECK/);
    expect(insert("metadata", "'nope'")).toThrow(/CHECK/);
    // A future kind needs no rebuild.
    expect(insert("kind, occurred_on", "'meeting', '2026-12-27'")).not.toThrow();
  });

  it("freezes kind, visibility, day and metadata but not the head fields", () => {
    addAuthoredRecordColumns(old);
    for (const set of [
      "kind = 'fact'",
      "visibility = 'owner'",
      "occurred_on = '2026-12-27'",
      "metadata = '{\"a\":1}'",
    ])
      expect(() => old.prepare(`UPDATE authored_pages SET ${set} WHERE id = 'a'`).run()).toThrow(
        /immutable/,
      );
    old.prepare("UPDATE authored_pages SET kind = kind, title = 'Renamed' WHERE id = 'a'").run();
    expect(old.prepare("SELECT title, kind FROM authored_pages WHERE id = 'a'").get()).toEqual({
      title: "Renamed",
      kind: "decision",
    });
  });

  it("keeps retirement request ids unique per actor", () => {
    addAuthoredRecordColumns(old);
    old
      .prepare(
        "INSERT INTO authored_edges (id, from_page_id, to_page_id, predicate, provenance, actor_id, request_id, created_at, updated_at) VALUES ('f','b','a','knows','{}','owner','r2',1,1)",
      )
      .run();
    old
      .prepare(
        "UPDATE authored_edges SET retired_at = 2, retired_actor_id = 'owner', retired_request_id = 'x' WHERE id = 'e'",
      )
      .run();
    expect(() =>
      old
        .prepare(
          "UPDATE authored_edges SET retired_at = 2, retired_actor_id = 'owner', retired_request_id = 'x' WHERE id = 'f'",
        )
        .run(),
    ).toThrow(/UNIQUE/);
  });
});

describe("active edge index", () => {
  const insert = (db: Database.Database, id: string, visibility: string, actor: string) =>
    db
      .prepare(
        "INSERT INTO authored_edges (id, from_page_id, to_page_id, predicate, visibility, provenance, actor_id, request_id, created_at, updated_at) VALUES (?, 'a', 'b', 'advises', ?, '{}', ?, ?, 1, 1)",
      )
      .run(id, visibility, actor, `r-${id}`);
  const definition = (db: Database.Database) =>
    db
      .prepare<[], { sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_authored_edges_active'",
      )
      .get()!.sql;

  it("replaces the graph index once, so a hidden owner-only edge never blocks an agent", () => {
    // Before: any second active edge with the key collides, whoever may see it.
    expect(() => insert(old, "s", "shared", "agent")).toThrow(/UNIQUE/);
    addAuthoredRecordColumns(old);
    const replaced = definition(old);
    expect(replaced).toMatch(/visibility/);
    addAuthoredRecordColumns(old);
    expect(definition(old)).toBe(replaced);

    insert(old, "s", "shared", "agent");
    insert(old, "o", "owner", "agent");
    expect(() => insert(old, "s2", "shared", "agent-2")).toThrow(/UNIQUE/);
    expect(() => insert(old, "o2", "owner", "agent")).toThrow(/UNIQUE/);
    expect(() => insert(old, "o3", "owner", "owner")).toThrow(/UNIQUE/);
    old.prepare("UPDATE authored_edges SET retired_at = 2 WHERE id = 'e'").run();
    insert(old, "o3", "owner", "owner");
  });

  it("is the same index on a fresh install", () => {
    const fresh = new Database(":memory:");
    runSchemaSetup(fresh);
    addAuthoredRecordColumns(old);
    expect(definition(fresh)).toBe(definition(old));
    fresh.close();
  });
});
