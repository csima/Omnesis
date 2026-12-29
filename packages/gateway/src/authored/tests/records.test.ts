// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSchemaSetup } from "../../data/schema.js";
import { applyAuthoredCommand } from "../store/commands.js";
import { readAuthored } from "../store/repository.js";
import { counts, create, EDITOR, OWNER, READER } from "./helpers.js";
import type {
  AuthoredActor,
  AuthoredCommand,
  AuthoredEdge,
  AuthoredPage,
  AuthoredQuery,
  AuthoredRevision,
} from "../domain/types.js";

// Synthetic people and companies only.
const AGENT: AuthoredActor = {
  id: "agent",
  owner: false,
  namespaces: ["memory", "journal"],
  write: true,
};

let dir: string;
let db: Database.Database;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omnesis-authored-records-"));
  db = new Database(join(dir, "gateway.db"));
  db.pragma("journal_mode = WAL");
  runSchemaSetup(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

let clock = 1_800_000_000_000;
const write = (actor: AuthoredActor, command: AuthoredCommand, authorize?: (ns: string) => void) =>
  applyAuthoredCommand(db, actor, command, true, () => ++clock, authorize);
const read = (actor: AuthoredActor, query: AuthoredQuery) => readAuthored(db, actor, query, true);
const pages = (actor: AuthoredActor, query: AuthoredQuery) =>
  (read(actor, query) as { pages: AuthoredPage[] }).pages;
const graph = (actor: AuthoredActor, id: string, asOf?: string) =>
  (read(actor, asOf ? { op: "graph", id, asOf } : { op: "graph", id }) as { edges: AuthoredEdge[] })
    .edges;

function record(slug: string, extra: Partial<AuthoredCommand> = {}, actor = OWNER): AuthoredPage {
  return write(
    actor,
    create({
      namespace: "memory",
      slug,
      title: slug.replace(/-/g, " "),
      markdown: `Synthetic ${slug}.`,
      kind: "person",
      ...extra,
    }),
  ).page;
}

function link(from: AuthoredPage, to: AuthoredPage, extra: Partial<AuthoredCommand> = {}) {
  return {
    op: "link" as const,
    requestId: randomUUID(),
    id: from.id,
    expectedRevision: from.revision,
    toId: to.id,
    predicate: "works at",
    ...extra,
  };
}

function unlink(from: AuthoredPage, to: AuthoredPage, extra: Partial<AuthoredCommand> = {}) {
  return {
    op: "unlink" as const,
    requestId: randomUUID(),
    id: from.id,
    expectedRevision: from.revision,
    toId: to.id,
    predicate: "works_at",
    ...extra,
  };
}

const head = (id: string) => (read(OWNER, { op: "get", id }) as { page: AuthoredPage }).page;

describe("typed records", () => {
  it("keeps a create without a kind a shared decision with empty metadata", () => {
    const { page } = write(OWNER, create());
    expect(page).toMatchObject({ kind: "decision", visibility: "shared", metadata: {} });
    expect(page).not.toHaveProperty("occurredOn");
  });

  it("defaults every other kind to the owner's visibility and keeps its metadata", () => {
    const page = record("maya-reeves", { metadata: { role: "designer", tags: ["a", "b"] } });
    expect(page).toMatchObject({
      kind: "person",
      visibility: "owner",
      metadata: { role: "designer", tags: ["a", "b"] },
    });
    expect(record("studio-northstar", { kind: "company", visibility: "shared" }).visibility).toBe(
      "shared",
    );
    expect(write(OWNER, create({ slug: "private-call", visibility: "owner" })).page).toMatchObject({
      kind: "decision",
      visibility: "owner",
    });
  });

  it("requires a day for a journal entry and keeps it", () => {
    expect(() =>
      write(OWNER, create({ namespace: "journal", slug: "d", kind: "journal" })),
    ).toThrow(/AUTHORED_INVALID/);
    const page = write(
      OWNER,
      create({
        namespace: "journal",
        slug: "2026-12-27",
        kind: "journal",
        occurredOn: "2026-12-27",
      }),
    ).page;
    expect(page).toMatchObject({ kind: "journal", occurredOn: "2026-12-27", visibility: "owner" });
    expect(counts(db)).toEqual({ pages: 1, revisions: 1, receipts: 1, events: 1 });
  });

  it("refuses an unknown kind, a bad day and metadata that is not a small object", () => {
    const bad: Array<Partial<AuthoredCommand>> = [
      { kind: "secret" as never },
      { occurredOn: "2026-02-30" },
      { occurredOn: "27/12/2026" },
      { visibility: "public" as never },
      { metadata: [] as never },
      { metadata: { blob: "x".repeat(9000) } },
      { metadata: { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } } },
    ];
    for (const extra of bad) expect(() => write(OWNER, create(extra))).toThrow(/AUTHORED_INVALID/);
    expect(counts(db).pages).toBe(0);
  });

  it("never lets an edit change kind, visibility, day or metadata", () => {
    const page = record("maya-reeves");
    for (const extra of [
      { kind: "fact" },
      { visibility: "shared" },
      { occurredOn: "2026-12-27" },
      { metadata: {} },
    ] as Array<Partial<AuthoredCommand>>) {
      expect(() =>
        write(OWNER, {
          op: "patch",
          requestId: randomUUID(),
          id: page.id,
          expectedRevision: 1,
          title: "Renamed",
          ...extra,
        }),
      ).toThrow(/AUTHORED_INVALID/);
    }
    expect(() =>
      db.prepare("UPDATE authored_pages SET visibility = 'shared' WHERE id = ?").run(page.id),
    ).toThrow(/immutable/);
    expect(() =>
      db.prepare("UPDATE authored_pages SET metadata = '{\"x\":1}' WHERE id = ?").run(page.id),
    ).toThrow(/immutable/);
    expect(head(page.id)).toMatchObject({ visibility: "owner", metadata: {}, revision: 1 });
  });

  it("lists by kind and by day, alone or together", () => {
    record("maya-reeves");
    record("studio-northstar", { kind: "company" });
    write(
      OWNER,
      create({ namespace: "journal", slug: "a", kind: "journal", occurredOn: "2026-12-26" }),
    );
    write(
      OWNER,
      create({ namespace: "journal", slug: "b", kind: "journal", occurredOn: "2026-12-27" }),
    );
    write(OWNER, create({ slug: "c", kind: "note", occurredOn: "2026-12-27" }));
    expect(pages(OWNER, { op: "list", kind: "person" }).map((p) => p.slug)).toEqual([
      "maya-reeves",
    ]);
    expect(pages(OWNER, { op: "list", occurredOn: "2026-12-27" }).map((p) => p.slug)).toEqual([
      "c",
      "b",
    ]);
    expect(
      pages(OWNER, { op: "list", kind: "journal", occurredOn: "2026-12-27" }).map((p) => p.slug),
    ).toEqual(["b"]);
    expect(pages(OWNER, { op: "list", namespace: "journal", kind: "person" })).toEqual([]);
  });

  it("records the op of each revision in the owner's history", () => {
    const page = record("maya-reeves");
    write(OWNER, {
      op: "archive",
      requestId: randomUUID(),
      id: page.id,
      expectedRevision: 1,
    });
    const history = pages(OWNER, { op: "history", id: page.id }) as AuthoredRevision[];
    expect(history.map((r) => r.op)).toEqual(["archive", "create"]);
    expect(history.every((r) => r.kind === "person" && r.visibility === "owner")).toBe(true);
  });
});

describe("owner-only records and agents", () => {
  it("hides an owner record from an agent on every read and write path", () => {
    const own = record("maya-reeves");
    const shared = record("studio-northstar", { kind: "company", visibility: "shared" });
    expect(pages(AGENT, { op: "list" }).map((p) => p.id)).toEqual([shared.id]);
    expect(pages(AGENT, { op: "list", kind: "person" })).toEqual([]);
    for (const query of [
      { op: "get", id: own.id },
      { op: "history", id: own.id },
      { op: "graph", id: own.id },
    ] as AuthoredQuery[])
      expect(() => read(AGENT, query)).toThrow(/AUTHORED_NOT_FOUND/);
    const writes: AuthoredCommand[] = [
      { op: "patch", requestId: randomUUID(), id: own.id, expectedRevision: 1, title: "x" },
      { op: "archive", requestId: randomUUID(), id: own.id, expectedRevision: 1 },
      { op: "restore", requestId: randomUUID(), id: own.id, expectedRevision: 1 },
      { op: "revert", requestId: randomUUID(), id: own.id, expectedRevision: 2, targetRevision: 1 },
      link(own, shared),
      link(shared, own, { predicate: "employs" }),
    ];
    for (const command of writes) expect(() => write(AGENT, command)).toThrow(/AUTHORED_NOT_FOUND/);
    expect(head(own.id).revision).toBe(1);
    expect(head(shared.id).revision).toBe(1);
  });

  it("lets an agent remember a private record and replay the same request", () => {
    const command = create({ namespace: "memory", slug: "prefers-tea", kind: "preference" });
    const first = write(AGENT, command);
    expect(first.page.visibility).toBe("owner");
    const again = write(AGENT, command);
    expect(again.replayed).toBe(true);
    expect(again.page.id).toBe(first.page.id);
    expect(counts(db).pages).toBe(1);
    // ...but cannot read or edit it afterwards.
    expect(() => read(AGENT, { op: "get", id: first.page.id })).toThrow(/AUTHORED_NOT_FOUND/);
    expect(() =>
      write(AGENT, {
        op: "archive",
        requestId: randomUUID(),
        id: first.page.id,
        expectedRevision: 1,
      }),
    ).toThrow(/AUTHORED_NOT_FOUND/);
  });

  it("does not replay a private create to an agent that lost the namespace", () => {
    const command = create({ namespace: "memory", slug: "prefers-tea", kind: "preference" });
    write(AGENT, command);
    const revoked = { ...AGENT, namespaces: ["journal"] };
    expect(() => write(revoked, command)).toThrow(/AUTHORED_NOT_FOUND/);
  });

  it("keeps legacy decision pages exactly as visible to agents as before", () => {
    const legacy = write(OWNER, create()).page;
    expect((read(READER, { op: "get", id: legacy.id }) as { page: AuthoredPage }).page.id).toBe(
      legacy.id,
    );
    expect(pages(EDITOR, { op: "list" })).toHaveLength(1);
  });
});

describe("link and unlink", () => {
  it("links two pages, bumps only the source revision and records provenance", () => {
    const maya = record("maya-reeves");
    const studio = record("studio-northstar", { kind: "company" });
    const result = write(OWNER, link(maya, studio, { reason: "met at a synthetic event" }));
    expect(result.replayed).toBe(false);
    expect(result.page).toMatchObject({ id: maya.id, revision: 2, title: maya.title });
    expect(result.edge).toMatchObject({
      fromId: maya.id,
      toId: studio.id,
      predicate: "works_at",
      label: "works at",
      visibility: "owner",
      direction: "out",
      peer: { id: studio.id, slug: "studio-northstar", kind: "company" },
      actorId: "owner",
      provenance: {
        op: "link",
        actorId: "owner",
        requestId: expect.any(String),
        sourceRevision: 2,
        reason: "met at a synthetic event",
      },
    });
    expect(head(studio.id).revision).toBe(1);
    const history = pages(OWNER, { op: "history", id: maya.id }) as AuthoredRevision[];
    expect(history.map((r) => [r.revision, r.op])).toEqual([
      [2, "link"],
      [1, "create"],
    ]);
    expect(counts(db)).toEqual({ pages: 2, revisions: 3, receipts: 3, events: 3 });
  });

  it("keeps a given label, dates and visibility", () => {
    const maya = record("maya-reeves");
    const studio = record("studio-northstar", { kind: "company" });
    const edge = write(
      OWNER,
      link(maya, studio, {
        label: "Lead designer",
        validFrom: "2024-01-01",
        validTo: "2025-06-30",
        visibility: "shared",
      }),
    ).edge!;
    expect(edge).toMatchObject({
      label: "Lead designer",
      validFrom: "2024-01-01",
      validTo: "2025-06-30",
      visibility: "shared",
    });
  });

  it("replays a retried link with the same edge and refuses changed input", () => {
    const maya = record("maya-reeves");
    const studio = record("studio-northstar", { kind: "company" });
    const command = link(maya, studio);
    const first = write(OWNER, command);
    const before = counts(db);
    const again = write(OWNER, command);
    expect(again).toMatchObject({ replayed: true, page: { revision: 2 } });
    expect(again.edge!.id).toBe(first.edge!.id);
    expect(counts(db)).toEqual(before);
    expect(() => write(OWNER, { ...command, label: "other" })).toThrow(/AUTHORED_CONFLICT/);
  });

  it("refuses a stale revision, a duplicate, a self edge and archived ends", () => {
    const maya = record("maya-reeves");
    const studio = record("studio-northstar", { kind: "company" });
    write(OWNER, link(maya, studio));
    expect(() => write(OWNER, link(maya, studio))).toThrow(/stale revision/);
    expect(() => write(OWNER, link(head(maya.id), studio))).toThrow(/edge already exists/);
    // The same pair with another start day is a separate fact.
    expect(
      write(OWNER, link(head(maya.id), studio, { validFrom: "2020-01-01" })).edge,
    ).toBeDefined();
    expect(() => write(OWNER, link(maya, maya))).toThrow(/AUTHORED_INVALID/);

    const archived = write(OWNER, {
      op: "archive",
      requestId: randomUUID(),
      id: studio.id,
      expectedRevision: 1,
    }).page;
    expect(() => write(OWNER, link(head(maya.id), archived, { predicate: "knows" }))).toThrow(
      /target page is archived/,
    );
    expect(() => write(OWNER, link(archived, head(maya.id), { predicate: "knows" }))).toThrow(
      /restore it first/,
    );
    expect(() =>
      write(OWNER, link(head(maya.id), { ...studio, id: randomUUID() }, { predicate: "knows" })),
    ).toThrow(/target page not found/);
  });

  it("refuses bad predicates and dates", () => {
    const maya = record("maya-reeves");
    const studio = record("studio-northstar", { kind: "company" });
    for (const extra of [
      { predicate: "  " },
      { predicate: "9lives" },
      { predicate: "x".repeat(65) },
      { validFrom: "2025-01-02", validTo: "2025-01-01" },
      { validTo: "2025-13-01" },
    ])
      expect(() => write(OWNER, link(maya, studio, extra))).toThrow(/AUTHORED_INVALID/);
    expect(() => write(OWNER, unlink(maya, studio, { label: "x" }))).toThrow(/AUTHORED_INVALID/);
    expect(() => write(OWNER, unlink(maya, studio, { validTo: "2025-01-01" }))).toThrow(
      /AUTHORED_INVALID/,
    );
    expect(head(maya.id).revision).toBe(1);
  });

  it("retires an edge on unlink, keeps the row, and lets it be linked again", () => {
    const maya = record("maya-reeves");
    const studio = record("studio-northstar", { kind: "company" });
    const first = write(OWNER, link(maya, studio)).edge!;
    const unlinked = write(OWNER, unlink(head(maya.id), studio, { predicate: "Works At" }));
    expect(unlinked.page.revision).toBe(3);
    expect(unlinked.edge).toMatchObject({ id: first.id, retiredAt: expect.any(Number) });
    expect(graph(OWNER, maya.id)).toEqual([]);
    expect(() => write(OWNER, unlink(head(maya.id), studio))).toThrow(/edge not found/);
    const again = write(OWNER, link(head(maya.id), studio)).edge!;
    expect(again.id).not.toBe(first.id);
    const rows = db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM authored_edges").get()!;
    expect(rows.n).toBe(2);
    expect(
      db
        .prepare<[string], { retired_actor_id: string }>(
          "SELECT retired_actor_id FROM authored_edges WHERE id = ?",
        )
        .get(first.id),
    ).toEqual({ retired_actor_id: "owner" });
  });

  it("replays a retried unlink with the retired edge", () => {
    const maya = record("maya-reeves");
    const studio = record("studio-northstar", { kind: "company" });
    write(OWNER, link(maya, studio));
    const command = unlink(head(maya.id), studio);
    const first = write(OWNER, command);
    const again = write(OWNER, command);
    expect(again.replayed).toBe(true);
    expect(again.edge).toEqual(first.edge);
  });

  it("matches an unlink on the start day", () => {
    const maya = record("maya-reeves");
    const studio = record("studio-northstar", { kind: "company" });
    write(OWNER, link(maya, studio, { validFrom: "2024-01-01" }));
    expect(() => write(OWNER, unlink(head(maya.id), studio))).toThrow(/edge not found/);
    expect(
      write(OWNER, unlink(head(maya.id), studio, { validFrom: "2024-01-01" })).edge,
    ).toBeDefined();
  });

  it("re-checks the target namespace under the write lock", () => {
    const maya = record("maya-reeves", { visibility: "shared" });
    const fund = write(
      OWNER,
      create({ namespace: "journal", slug: "fund", kind: "company", visibility: "shared" }),
    ).page;
    const seen: string[] = [];
    const authorize = (ns: string) => {
      seen.push(ns);
      if (ns === "journal") throw new Error("AUTHORED_ACCESS_CHANGED");
    };
    expect(() => write(AGENT, link(maya, fund), authorize)).toThrow(/ACCESS_CHANGED/);
    expect(seen).toEqual(["memory", "journal"]);
    expect(head(maya.id).revision).toBe(1);
    expect(graph(OWNER, maya.id)).toEqual([]);
  });

  it("does not let a reader link", () => {
    const shared = write(OWNER, create({ slug: "a" })).page;
    const other = write(OWNER, create({ slug: "b" })).page;
    expect(() => write(READER, link(shared, other))).toThrow(/AUTHORED_FORBIDDEN/);
  });
});

describe("graph", () => {
  function triangle() {
    const maya = record("maya-reeves", { visibility: "shared" });
    const studio = record("studio-northstar", { kind: "company", visibility: "shared" });
    const fund = record("harbor-fund", { kind: "company", visibility: "shared" });
    write(OWNER, link(maya, studio, { visibility: "shared", validFrom: "2024-01-01" }));
    write(OWNER, link(fund, studio, { predicate: "invested-in", visibility: "shared" }));
    write(OWNER, link(head(maya.id), fund, { predicate: "advises", validTo: "2023-12-31" }));
    return { maya: head(maya.id), studio: head(studio.id), fund: head(fund.id) };
  }

  it("returns edges in both directions, outgoing first, with the other end", () => {
    const { maya, studio, fund } = triangle();
    const edges = graph(OWNER, studio.id);
    expect(edges.map((e) => [e.direction, e.predicate, e.peer.id])).toEqual([
      ["in", "invested_in", fund.id],
      ["in", "works_at", maya.id],
    ]);
    const mine = graph(OWNER, maya.id);
    expect(mine.map((e) => [e.direction, e.predicate, e.toId])).toEqual([
      ["out", "advises", fund.id],
      ["out", "works_at", studio.id],
    ]);
    expect(graph(OWNER, fund.id).map((e) => e.direction)).toEqual(["out", "in"]);
  });

  it("filters by the day an edge held, inclusive", () => {
    const { maya } = triangle();
    expect(graph(OWNER, maya.id, "2023-12-31").map((e) => e.predicate)).toEqual(["advises"]);
    expect(graph(OWNER, maya.id, "2024-01-01").map((e) => e.predicate)).toEqual(["works_at"]);
    expect(() => read(OWNER, { op: "graph", id: maya.id, asOf: "2024-1-1" })).toThrow(
      /AUTHORED_INVALID/,
    );
  });

  it("hides edges to archived pages and brings them back on restore", () => {
    const { maya, studio } = triangle();
    const archived = write(OWNER, {
      op: "archive",
      requestId: randomUUID(),
      id: studio.id,
      expectedRevision: studio.revision,
    }).page;
    expect(graph(OWNER, maya.id).map((e) => e.predicate)).toEqual(["advises"]);
    expect(graph(OWNER, studio.id)).toEqual([]);
    write(OWNER, {
      op: "restore",
      requestId: randomUUID(),
      id: studio.id,
      expectedRevision: archived.revision,
    });
    expect(graph(OWNER, maya.id)).toHaveLength(2);
  });

  it("shows an agent only shared edges between shared pages it may see, without provenance", () => {
    const { maya, studio, fund } = triangle();
    const secret = record("quiet-partner", { kind: "company" });
    write(OWNER, link(secret, studio, { predicate: "owns", visibility: "shared" }));
    const elsewhere = write(
      OWNER,
      create({ namespace: "vault", slug: "x", kind: "company", visibility: "shared" }),
    ).page;
    write(OWNER, link(elsewhere, studio, { predicate: "owns", visibility: "shared" }));

    const edges = graph(AGENT, studio.id);
    expect(edges.map((e) => [e.predicate, e.peer.id])).toEqual([
      ["invested_in", fund.id],
      ["works_at", maya.id],
    ]);
    for (const edge of edges) {
      expect(edge).not.toHaveProperty("actorId");
      expect(edge).not.toHaveProperty("provenance");
    }
    // The owner-visibility "advises" edge stays hidden even though both ends are shared.
    expect(graph(AGENT, maya.id).map((e) => e.predicate)).toEqual(["works_at"]);
    expect(graph(OWNER, studio.id)).toHaveLength(4);
    expect(graph(OWNER, studio.id).every((e) => e.provenance !== undefined)).toBe(true);
  });

  it("refuses an agent's unlink of an edge it cannot see", () => {
    const { maya, fund } = triangle();
    expect(() => write(AGENT, unlink(maya, fund, { predicate: "advises" }))).toThrow(
      /edge not found/,
    );
    expect(head(maya.id).revision).toBe(maya.revision);
  });

  it("answers an agent the same whether or not the owner keeps a hidden edge", () => {
    type Outcome = { revision: number; edge?: string[] } | { error: string };
    const outcome = (fn: () => { page: AuthoredPage; edge?: AuthoredEdge }): Outcome => {
      try {
        const { page, edge } = fn();
        return edge
          ? { revision: page.revision, edge: [edge.predicate, edge.visibility] }
          : { revision: page.revision };
      } catch (error) {
        return { error: String(error) };
      }
    };
    const run = (prefix: string, hidden: boolean) => {
      const maya = record(`${prefix}-maya`, { visibility: "shared" });
      const fund = record(`${prefix}-fund`, { kind: "company", visibility: "shared" });
      if (hidden) write(OWNER, link(maya, fund, { predicate: "advises" }));
      const seen = () => head(maya.id);
      const own = () => outcome(() => write(AGENT, link(seen(), fund, { predicate: "advises" })));
      const shared = () =>
        outcome(() =>
          write(AGENT, link(seen(), fund, { predicate: "advises", visibility: "shared" })),
        );
      const retire = () =>
        outcome(() => write(AGENT, unlink(seen(), fund, { predicate: "advises" })));
      const steps = [retire(), shared(), shared(), own(), retire(), retire(), own(), own()];
      return { maya, fund, steps, graph: graph(AGENT, maya.id) };
    };
    const quiet = run("quiet", false);
    const kept = run("kept", true);
    // Revisions differ by the owner's own link; everything else matches.
    const shift = (steps: Outcome[], by: number) =>
      steps.map((s) => ("revision" in s ? { ...s, revision: s.revision - by } : s));
    expect(shift(kept.steps, 1)).toEqual(quiet.steps);
    expect(kept.graph).toEqual([]);
    expect(
      quiet.steps.map((s) => ("error" in s ? s.error.match(/AUTHORED_\w+/)?.[0] : "ok")),
    ).toEqual([
      "AUTHORED_NOT_FOUND",
      "ok",
      "AUTHORED_CONFLICT",
      "AUTHORED_CONFLICT",
      "ok",
      "AUTHORED_NOT_FOUND",
      "ok",
      "AUTHORED_CONFLICT",
    ]);
    // The agent retired only its shared edge: the owner's and its own owner-only edges stay.
    const left = graph(OWNER, kept.maya.id).map((e) => [e.visibility, e.actorId]);
    expect(left.sort()).toEqual([
      ["owner", "agent"],
      ["owner", "owner"],
    ]);
    // The owner retires one duplicate per unlink, oldest first.
    const first = write(OWNER, unlink(head(kept.maya.id), kept.fund, { predicate: "advises" }));
    expect(first.edge).toMatchObject({ actorId: "owner", retiredAt: expect.any(Number) });
    const second = write(OWNER, unlink(head(kept.maya.id), kept.fund, { predicate: "advises" }));
    expect(second.edge).toMatchObject({ actorId: "agent", retiredAt: expect.any(Number) });
    expect(() =>
      write(OWNER, unlink(head(kept.maya.id), kept.fund, { predicate: "advises" })),
    ).toThrow(/edge not found/);
  });

  it("still refuses the owner a duplicate of any active edge", () => {
    const maya = record("maya-reeves", { visibility: "shared" });
    const fund = record("harbor-fund", { kind: "company", visibility: "shared" });
    write(AGENT, link(maya, fund, { predicate: "advises" }));
    expect(() => write(OWNER, link(head(maya.id), fund, { predicate: "advises" }))).toThrow(
      /edge already exists/,
    );
    expect(() =>
      write(OWNER, link(head(maya.id), fund, { predicate: "advises", visibility: "shared" })),
    ).toThrow(/edge already exists/);
  });

  it("does not show edges in get, list or history", () => {
    const { maya } = triangle();
    const text = JSON.stringify([
      read(OWNER, { op: "get", id: maya.id }),
      read(OWNER, { op: "list" }),
      read(OWNER, { op: "history", id: maya.id }),
    ]);
    expect(text).not.toMatch(/works_at|invested_in|advises/);
  });

  it("reverts title and markdown without touching edges", () => {
    const { maya } = triangle();
    const patched = write(OWNER, {
      op: "patch",
      requestId: randomUUID(),
      id: maya.id,
      expectedRevision: maya.revision,
      title: "Maya R.",
    }).page;
    write(OWNER, {
      op: "revert",
      requestId: randomUUID(),
      id: maya.id,
      expectedRevision: patched.revision,
      targetRevision: 1,
    });
    expect(head(maya.id).title).toBe("maya reeves");
    expect(graph(OWNER, maya.id)).toHaveLength(2);
  });
});
