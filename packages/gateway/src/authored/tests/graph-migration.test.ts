// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KEYED_MIGRATIONS } from "../../data/keyed-migrations.js";
import { runMigrations } from "../../data/migrations.js";
import { runSchemaSetup } from "../../data/schema.js";
import { AUTHORED_MIGRATIONS, createAuthoredGraphTables } from "../store/migrations.js";
import { readAuthored } from "../store/repository.js";
import { OWNER, READER } from "./helpers.js";

const KEY = "2026-12-28-csima-authored-graph";

let db: Database.Database;
beforeEach(() => {
  db = new Database(":memory:");
  runSchemaSetup(db);
  for (const [id, namespace] of [
    ["ada", "people"],
    ["acme", "companies"],
    ["fund", "companies"],
    ["note", "decisions"],
  ]) {
    db.prepare(
      "INSERT INTO authored_pages (id, namespace, slug, title, markdown, revision, archived, created_at, updated_at) VALUES (?, ?, ?, ?, 'synthetic', 1, 0, 1, 1)",
    ).run(id, namespace, id, id);
  }
});
afterEach(() => db.close());

interface Edge {
  id: string;
  from_page_id: string;
  to_page_id: string;
  predicate: string;
  label?: string | null;
  valid_from?: string | null;
  valid_to?: string | null;
  visibility?: string;
  provenance?: string;
  metadata?: string;
  request_id?: string;
}

let seq = 0;
function insert(edge: Edge): void {
  const row = {
    label: null,
    valid_from: null,
    valid_to: null,
    provenance: '{"source":"synthetic"}',
    request_id: `r${++seq}`,
    ...edge,
  };
  const cols = Object.keys(row);
  db.prepare(
    `INSERT INTO authored_edges (${cols.join(", ")}, actor_id, created_at, updated_at)
     VALUES (${cols.map((c) => `@${c}`).join(", ")}, 'owner', 1, 1)`,
  ).run(row);
}

const outgoing = (page: string) =>
  db
    .prepare<[string], { predicate: string; to_page_id: string }>(
      "SELECT predicate, to_page_id FROM authored_edges WHERE from_page_id = ? AND retired_at IS NULL ORDER BY predicate",
    )
    .all(page);
const incoming = (page: string) =>
  db
    .prepare<[string], { predicate: string; from_page_id: string }>(
      "SELECT predicate, from_page_id FROM authored_edges WHERE to_page_id = ? AND retired_at IS NULL ORDER BY predicate",
    )
    .all(page);
const plan = (sql: string) =>
  db
    .prepare<[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((r) => r.detail)
    .join("\n");

describe("authored graph migration", () => {
  it("is registered once, keyed after authored core, without touching cursors", () => {
    const keys = KEYED_MIGRATIONS.map((m) => m.key);
    expect(keys.filter((k) => k === KEY)).toHaveLength(1);
    expect(keys.indexOf(KEY)).toBeGreaterThan(keys.indexOf("2026-12-27-csima-authored-core"));
    const graph = AUTHORED_MIGRATIONS.find((m) => m.key === KEY);
    expect(graph?.invalidatesSourceCursors).toBe(false);
    expect(graph?.up).toBe(createAuthoredGraphTables);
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
    expect(
      fresh.prepare("SELECT name FROM sqlite_master WHERE name = 'authored_edges'").get(),
    ).toEqual({ name: "authored_edges" });
    fresh.close();
  });

  it("upgrades a core-only database idempotently, keeping pages, revisions and edges", () => {
    const old = new Database(":memory:");
    runSchemaSetup(old);
    old.exec("DROP TABLE authored_edges");
    old
      .prepare(
        "INSERT INTO authored_pages (id, namespace, slug, title, markdown, revision, archived, created_at, updated_at) VALUES ('a','n','a','t','m',1,0,1,1), ('b','n','b','t','m',1,0,1,1)",
      )
      .run();
    old
      .prepare(
        "INSERT INTO authored_revisions (page_id, revision, op, title, markdown, archived, actor_id, request_id, digest, created_at) VALUES ('a',1,'create','t','m',0,'o','r','d',1)",
      )
      .run();
    createAuthoredGraphTables(old);
    old
      .prepare(
        "INSERT INTO authored_edges (id, from_page_id, to_page_id, predicate, provenance, actor_id, request_id, created_at, updated_at) VALUES ('e','a','b','advises','{}','o','r',1,1)",
      )
      .run();
    createAuthoredGraphTables(old);
    runSchemaSetup(old);
    const n = (t: string) =>
      (old.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    expect([n("authored_pages"), n("authored_revisions"), n("authored_edges")]).toEqual([2, 1, 1]);
    old.close();
  });

  it("stores the four business predicates and walks them in both directions", () => {
    insert({ id: "e1", from_page_id: "fund", to_page_id: "acme", predicate: "invested_in" });
    insert({ id: "e2", from_page_id: "ada", to_page_id: "acme", predicate: "works_at" });
    insert({ id: "e3", from_page_id: "ada", to_page_id: "fund", predicate: "founded" });
    insert({ id: "e4", from_page_id: "ada", to_page_id: "acme", predicate: "advises" });
    expect(outgoing("ada")).toEqual([
      { predicate: "advises", to_page_id: "acme" },
      { predicate: "founded", to_page_id: "fund" },
      { predicate: "works_at", to_page_id: "acme" },
    ]);
    expect(incoming("acme")).toEqual([
      { predicate: "advises", from_page_id: "ada" },
      { predicate: "invested_in", from_page_id: "fund" },
      { predicate: "works_at", from_page_id: "ada" },
    ]);
    expect(incoming("ada")).toEqual([]);
  });

  it("indexes both lookup directions", () => {
    expect(plan("SELECT id FROM authored_edges WHERE from_page_id = 'a'")).toMatch(
      /USING (COVERING )?INDEX (idx_authored_edges_from|idx_authored_edges_active)/,
    );
    expect(plan("SELECT id FROM authored_edges WHERE to_page_id = 'a'")).toMatch(
      /USING (COVERING )?INDEX idx_authored_edges_to/,
    );
    expect(
      plan("SELECT id FROM authored_edges WHERE to_page_id = 'a' AND predicate = 'founded'"),
    ).toMatch(/idx_authored_edges_to \(to_page_id=\? AND predicate=\?\)/);
  });

  it("accepts unknown predicates, original labels and arbitrary object metadata", () => {
    insert({
      id: "e1",
      from_page_id: "ada",
      to_page_id: "note",
      predicate: "board_observer_of2",
      label: "Board observer (non-voting)",
      metadata: '{"round":"Series A","nested":{"ok":true}}',
      provenance: '{"page":"note","revision":1}',
    });
    const row = db.prepare("SELECT * FROM authored_edges WHERE id = 'e1'").get() as Edge;
    expect(row.label).toBe("Board observer (non-voting)");
    expect(JSON.parse(row.metadata ?? "")).toEqual({ round: "Series A", nested: { ok: true } });
    for (const predicate of ["", "Works_At", "works at", "1st", "_x", "a".repeat(65)]) {
      expect(() =>
        insert({ id: `bad-${predicate}`, from_page_id: "ada", to_page_id: "acme", predicate }),
      ).toThrow(/CHECK/);
    }
    for (const metadata of ["[]", "not json", '"s"']) {
      expect(() =>
        insert({ id: "m", from_page_id: "ada", to_page_id: "acme", predicate: "x", metadata }),
      ).toThrow(/CHECK/);
    }
    expect(() =>
      insert({
        id: "p",
        from_page_id: "ada",
        to_page_id: "acme",
        predicate: "x",
        provenance: "[]",
      }),
    ).toThrow(/CHECK/);
  });

  it("defaults to owner-only and widens only to an explicit share", () => {
    insert({ id: "e1", from_page_id: "ada", to_page_id: "acme", predicate: "works_at" });
    insert({
      id: "e2",
      from_page_id: "fund",
      to_page_id: "acme",
      predicate: "invested_in",
      visibility: "shared",
    });
    expect(db.prepare("SELECT id, visibility FROM authored_edges ORDER BY id").all()).toEqual([
      { id: "e1", visibility: "owner" },
      { id: "e2", visibility: "shared" },
    ]);
    for (const visibility of ["public", "", "OWNER"]) {
      expect(() =>
        insert({ id: "v", from_page_id: "ada", to_page_id: "fund", predicate: "x", visibility }),
      ).toThrow(/CHECK/);
    }
  });

  it("rejects missing or self endpoints and invalid intervals", () => {
    expect(() =>
      insert({ id: "a", from_page_id: "ghost", to_page_id: "acme", predicate: "x" }),
    ).toThrow(/endpoint missing/);
    expect(() =>
      insert({ id: "b", from_page_id: "ada", to_page_id: "ghost", predicate: "x" }),
    ).toThrow(/endpoint missing/);
    expect(() =>
      insert({ id: "c", from_page_id: "ada", to_page_id: "ada", predicate: "x" }),
    ).toThrow(/CHECK/);
    const dated = (id: string, valid_from: string | null, valid_to: string | null) =>
      insert({
        id,
        from_page_id: "ada",
        to_page_id: "acme",
        predicate: `p${id}`,
        valid_from,
        valid_to,
      });
    expect(() => dated("d", "2020-01-02", "2020-01-01")).toThrow(/CHECK/);
    expect(() => dated("e", "2019-02-30", null)).toThrow(/CHECK/);
    expect(() => dated("f", null, "2020")).toThrow(/CHECK/);
    expect(() => dated("g", "2020-01-01T00:00:00", null)).toThrow(/CHECK/);
    dated("h", "2020-01-01", "2020-01-01");
    dated("i", null, "2021-06-30");
    dated("j", "2018-03-01", null);
    expect(db.prepare("SELECT COUNT(*) AS n FROM authored_edges").get()).toEqual({ n: 3 });
  });

  it("keeps one active edge per endpoints, predicate and start, and preserves history", () => {
    const base = { from_page_id: "ada", to_page_id: "acme", predicate: "works_at" };
    insert({ ...base, id: "e1", valid_from: "2018-01-01" });
    expect(() => insert({ ...base, id: "e2", valid_from: "2018-01-01" })).toThrow(/UNIQUE/);
    insert({ ...base, id: "e3", valid_from: "2023-05-01" });
    insert({ ...base, id: "e4" });
    expect(() => insert({ ...base, id: "e5" })).toThrow(/UNIQUE/);
    expect(() => insert({ ...base, id: "e1", valid_from: "2030-01-01" })).toThrow(/UNIQUE|PRIMARY/);

    db.prepare("UPDATE authored_edges SET retired_at = 2, updated_at = 2 WHERE id = 'e1'").run();
    insert({ ...base, id: "e6", valid_from: "2018-01-01", valid_to: "2022-12-31" });
    expect(() =>
      db.prepare("UPDATE authored_edges SET retired_at = NULL WHERE id = 'e1'").run(),
    ).toThrow(/retired authored edges are immutable/);
    expect(() =>
      db.prepare("UPDATE authored_edges SET to_page_id = 'fund' WHERE id = 'e3'").run(),
    ).toThrow(/identity is immutable/);
    expect(() => db.prepare("UPDATE authored_edges SET id = 'z' WHERE id = 'e3'").run()).toThrow(
      /identity is immutable/,
    );
    expect(() => db.prepare("DELETE FROM authored_edges").run()).toThrow(/not deleted/);
    db.prepare(
      "UPDATE authored_edges SET label = 'Engineer', updated_at = 3 WHERE id = 'e3'",
    ).run();
    expect(db.prepare("SELECT id FROM authored_edges ORDER BY id").all()).toEqual(
      ["e1", "e3", "e4", "e6"].map((id) => ({ id })),
    );
  });

  it("makes a repeated request id a no-op duplicate, not a second edge", () => {
    insert({
      id: "e1",
      from_page_id: "ada",
      to_page_id: "acme",
      predicate: "advises",
      request_id: "same",
    });
    expect(() =>
      insert({
        id: "e2",
        from_page_id: "ada",
        to_page_id: "fund",
        predicate: "advises",
        request_id: "same",
      }),
    ).toThrow(/UNIQUE/);
  });

  it("leaks nothing through existing authored reads", () => {
    insert({ id: "e1", from_page_id: "ada", to_page_id: "note", predicate: "advises" });
    db.prepare("UPDATE authored_pages SET archived = 1 WHERE id = 'note'").run();
    const owner = [
      readAuthored(db, OWNER, { op: "list" }, true),
      readAuthored(db, OWNER, { op: "get", id: "ada" }, true),
      readAuthored(db, OWNER, { op: "history", id: "ada" }, true),
    ];
    expect(JSON.stringify(owner)).not.toMatch(/advises|edge|"e1"/);
    const reader = readAuthored(db, READER, { op: "list" }, true);
    expect(JSON.stringify(reader)).not.toMatch(/advises|"ada"|acme|fund/);
  });
});
