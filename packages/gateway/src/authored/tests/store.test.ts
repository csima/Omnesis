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
import { counts, create, EDITOR, OUTSIDER, OWNER, READER } from "./helpers.js";
import type { AuthoredActor, AuthoredCommand, AuthoredRevision } from "../domain/types.js";

let dir: string;
let db: Database.Database;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omnesis-authored-"));
  db = open();
  runSchemaSetup(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function open(): Database.Database {
  const conn = new Database(join(dir, "gateway.db"));
  conn.pragma("journal_mode = WAL");
  conn.pragma("busy_timeout = 5000");
  return conn;
}

const write = (actor: AuthoredActor, command: AuthoredCommand, conn = db) =>
  applyAuthoredCommand(conn, actor, command, true);
const read = (actor: AuthoredActor, query: Parameters<typeof readAuthored>[2]) =>
  readAuthored(db, actor, query, true);

function seed(actor: AuthoredActor = OWNER) {
  return write(actor, create()).page;
}

function patch(id: string, expectedRevision: number, extra: Partial<AuthoredCommand> = {}) {
  return { op: "patch" as const, requestId: randomUUID(), id, expectedRevision, ...extra };
}

describe("create", () => {
  it("assigns a server id, revision 1 and epoch-ms dates", () => {
    const { page, replayed } = write(OWNER, create());
    expect(replayed).toBe(false);
    expect(page).toMatchObject({
      namespace: "decisions",
      slug: "local-inference",
      revision: 1,
      archived: false,
    });
    expect(page.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isInteger(page.createdAt)).toBe(true);
    expect(page.updatedAt).toBe(page.createdAt);
    expect(counts(db)).toEqual({ pages: 1, revisions: 1, receipts: 1, events: 1 });
  });

  it("conflicts on a duplicate namespace and slug and writes nothing", () => {
    seed();
    expect(() => write(OWNER, create())).toThrow(/AUTHORED_CONFLICT/);
    expect(counts(db).pages).toBe(1);
  });

  it("lets the same slug live in another namespace", () => {
    seed();
    expect(write(OWNER, create({ namespace: "notes" })).page.namespace).toBe("notes");
  });
});

describe("idempotent receipts", () => {
  it("returns the original receipt for an identical retry with no new rows", () => {
    const command = create();
    const first = write(EDITOR, command);
    const before = counts(db);
    const retry = write(EDITOR, command);
    expect(retry.replayed).toBe(true);
    expect(retry.page).toEqual(first.page);
    expect(counts(db)).toEqual(before);
  });

  it("replays the revision of the receipt even after later edits", () => {
    const created = seed();
    const edit = patch(created.id, 1, { markdown: "Second wording." });
    const first = write(OWNER, edit);
    write(OWNER, patch(created.id, 2, { markdown: "Third wording." }));
    const retry = write(OWNER, edit);
    expect(retry).toMatchObject({ replayed: true });
    expect(retry.page.revision).toBe(first.page.revision);
    expect(retry.page.markdown).toBe("Second wording.");
  });

  it("rejects changed input under the same request id", () => {
    const command = create();
    write(OWNER, command);
    expect(() => write(OWNER, { ...command, title: "Different" })).toThrow(/AUTHORED_CONFLICT/);
  });

  it("scopes request ids to the actor", () => {
    const requestId = randomUUID();
    const a = write(OWNER, create({ requestId }));
    const b = write(EDITOR, create({ requestId, slug: "other" }));
    expect(a.replayed).toBe(false);
    expect(b.replayed).toBe(false);
  });

  it("does not replay to an actor who lost access", () => {
    const command = create();
    write(EDITOR, command);
    expect(() => write({ ...EDITOR, namespaces: [] }, command)).toThrow(/AUTHORED_NOT_FOUND/);
    expect(() => write({ ...EDITOR, write: false }, command)).toThrow(/AUTHORED_FORBIDDEN/);
  });
});

describe("compare and set", () => {
  it("applies a patch against the head and records history", () => {
    const created = seed();
    const { page } = write(
      OWNER,
      patch(created.id, 1, { title: "Use local inference v2", reason: "clarify" }),
    );
    expect(page).toMatchObject({ revision: 2, title: "Use local inference v2" });
    expect(page.createdAt).toBe(created.createdAt);
    const { pages } = read(OWNER, { op: "history", id: created.id }) as {
      pages: { revision: number; title: string; markdown: string }[];
    };
    expect(pages.map((p) => p.revision)).toEqual([2, 1]);
    expect(pages[1]).toMatchObject({
      title: "Use local inference",
      markdown: "We run models on our own hardware.",
    });
    const row = db
      .prepare("SELECT actor_id, reason FROM authored_revisions WHERE revision = 2")
      .get();
    expect(row).toEqual({ actor_id: "owner", reason: "clarify" });
  });

  it("fails a stale update without mutating anything", () => {
    const created = seed();
    write(OWNER, patch(created.id, 1, { markdown: "Edit A" }));
    const before = counts(db);
    expect(() => write(OWNER, patch(created.id, 1, { markdown: "Edit B" }))).toThrow(
      /AUTHORED_CONFLICT.*revision 2/,
    );
    expect(counts(db)).toEqual(before);
    expect(
      (read(OWNER, { op: "get", id: created.id }) as { page: { markdown: string } }).page.markdown,
    ).toBe("Edit A");
  });

  it("refuses a patch that changes nothing, and immutable namespace or slug", () => {
    const created = seed();
    expect(() => write(OWNER, patch(created.id, 1, { title: created.title }))).toThrow(
      /changes nothing/,
    );
    expect(() => write(OWNER, patch(created.id, 1, { title: "x", slug: "moved" }))).toThrow(
      /slug is immutable/,
    );
    expect(() => write(OWNER, patch(created.id, 1, { title: "x", namespace: "moved" }))).toThrow(
      /namespace is immutable/,
    );
    expect(counts(db).revisions).toBe(1);
  });

  it("reports a missing page", () => {
    expect(() => write(OWNER, patch("missing", 1, { title: "x" }))).toThrow(/AUTHORED_NOT_FOUND/);
  });
});

describe("transaction concurrency", () => {
  it("lets exactly one of two connections racing on the same base win", () => {
    const created = seed();
    const other = open();
    try {
      // Two connections of one database file, both holding the same base.
      const first = write(OWNER, patch(created.id, 1, { markdown: "from A" }));
      expect(() => write(OWNER, patch(created.id, 1, { markdown: "from B" }), other)).toThrow(
        /AUTHORED_CONFLICT/,
      );
      expect(first.page.revision).toBe(2);
      expect(counts(db).revisions).toBe(2);
      expect(counts(other)).toEqual(counts(db));
    } finally {
      other.close();
    }
  });

  it("rolls back every row when a late step fails", () => {
    const created = seed();
    db.exec(
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON authored_receipts BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    const before = counts(db);
    expect(() => write(OWNER, patch(created.id, 1, { markdown: "never lands" }))).toThrow(/boom/);
    expect(counts(db)).toEqual(before);
    expect(
      (read(OWNER, { op: "get", id: created.id }) as { page: { revision: number } }).page.revision,
    ).toBe(1);
  });
});

describe("archive, restore and revert", () => {
  it("archives and restores as new revisions and keeps archived pages listed", () => {
    const created = seed();
    const archived = write(OWNER, {
      op: "archive",
      requestId: randomUUID(),
      id: created.id,
      expectedRevision: 1,
      reason: "obsolete",
    }).page;
    expect(archived).toMatchObject({ revision: 2, archived: true });
    expect(
      (read(OWNER, { op: "list" }) as { pages: { archived: boolean }[] }).pages.map(
        (p) => p.archived,
      ),
    ).toEqual([true]);
    expect(() => write(OWNER, patch(created.id, 2, { title: "x" }))).toThrow(/archived/);
    expect(() =>
      write(OWNER, { op: "archive", requestId: randomUUID(), id: created.id, expectedRevision: 2 }),
    ).toThrow(/already archived/);
    const restored = write(OWNER, {
      op: "restore",
      requestId: randomUUID(),
      id: created.id,
      expectedRevision: 2,
    }).page;
    expect(restored).toMatchObject({ revision: 3, archived: false });
    expect(() =>
      write(OWNER, { op: "restore", requestId: randomUUID(), id: created.id, expectedRevision: 3 }),
    ).toThrow(/not archived/);
    const { pages } = read(OWNER, { op: "history", id: created.id }) as {
      pages: { archived: boolean }[];
    };
    expect(pages.map((p) => p.archived)).toEqual([false, true, false]);
  });

  it("reverts by creating a new head, never rewriting history", () => {
    const created = seed();
    write(OWNER, patch(created.id, 1, { markdown: "Bad edit" }));
    const reverted = write(OWNER, {
      op: "revert",
      requestId: randomUUID(),
      id: created.id,
      expectedRevision: 2,
      targetRevision: 1,
      reason: "rollback",
    }).page;
    expect(reverted).toMatchObject({ revision: 3, markdown: created.markdown });
    const rows = db
      .prepare(
        "SELECT revision, op, reverted_from, markdown FROM authored_revisions ORDER BY revision",
      )
      .all();
    expect(rows).toEqual([
      { revision: 1, op: "create", reverted_from: null, markdown: created.markdown },
      { revision: 2, op: "patch", reverted_from: null, markdown: "Bad edit" },
      { revision: 3, op: "revert", reverted_from: 1, markdown: created.markdown },
    ]);
  });

  it("rejects a revert to a missing revision or from a stale base", () => {
    const created = seed();
    write(OWNER, patch(created.id, 1, { markdown: "two" }));
    const revert = (expectedRevision: number, targetRevision: number) => ({
      op: "revert" as const,
      requestId: randomUUID(),
      id: created.id,
      expectedRevision,
      targetRevision,
    });
    expect(() => write(OWNER, revert(2, 1 + 8))).toThrow(/AUTHORED_INVALID/);
    expect(() => write(OWNER, revert(3, 2))).toThrow(/AUTHORED_CONFLICT/);
    write(OWNER, revert(2, 1));
    expect(() => write(OWNER, revert(2, 1))).toThrow(/AUTHORED_CONFLICT/);
  });
});

describe("access", () => {
  it("lets a namespace editor write and a reader only read", () => {
    const created = seed(EDITOR);
    expect(() => write(READER, patch(created.id, 1, { title: "x" }))).toThrow(/AUTHORED_FORBIDDEN/);
    expect(() => write(READER, create({ slug: "new" }))).toThrow(/AUTHORED_FORBIDDEN/);
    expect((read(READER, { op: "get", id: created.id }) as { page: { id: string } }).page.id).toBe(
      created.id,
    );
  });

  it("refuses to create outside the actor's namespaces", () => {
    expect(() => write(EDITOR, create({ namespace: "secret" }))).toThrow(/AUTHORED_FORBIDDEN/);
  });

  it("hides pages of other namespaces as not found on every path", () => {
    const created = seed();
    for (const query of [
      { op: "get" as const, id: created.id },
      { op: "history" as const, id: created.id },
    ]) {
      expect(() => read(OUTSIDER, query)).toThrow(/AUTHORED_NOT_FOUND/);
    }
    expect(() => write(OUTSIDER, patch(created.id, 1, { title: "x" }))).toThrow(
      /AUTHORED_NOT_FOUND/,
    );
    expect(() =>
      write(OUTSIDER, {
        op: "archive",
        requestId: randomUUID(),
        id: created.id,
        expectedRevision: 1,
      }),
    ).toThrow(/AUTHORED_NOT_FOUND/);
    expect(() => read(OUTSIDER, { op: "get", id: "missing" })).toThrow(/AUTHORED_NOT_FOUND/);
    expect(read(OUTSIDER, { op: "list" })).toEqual({ pages: [] });
    expect(() => read(OUTSIDER, { op: "list", namespace: "decisions" })).toThrow(
      /AUTHORED_FORBIDDEN/,
    );
  });

  it("scopes list to the actor and lets the owner see every namespace", () => {
    seed();
    write(OWNER, create({ namespace: "other", slug: "x" }));
    const slugs = (a: AuthoredActor) =>
      (read(a, { op: "list" }) as { pages: { namespace: string }[] }).pages.map((p) => p.namespace);
    expect(slugs(OWNER)).toEqual(["decisions", "other"]);
    expect(slugs(READER)).toEqual(["decisions"]);
    expect(slugs({ ...READER, namespaces: [] })).toEqual([]);
  });

  it("lets the owner bypass namespace and write flags", () => {
    expect(
      write({ id: "o2", owner: true, namespaces: [], write: false }, create()).page.revision,
    ).toBe(1);
  });
});

describe("history authorship", () => {
  it("shows the owner who wrote each revision and why, and nothing to anyone else", () => {
    const created = seed(EDITOR);
    write(
      OWNER,
      patch(created.id, 1, { title: "Use local inference v2", reason: "Clarify <scope>" }),
    );
    const owner = read(OWNER, { op: "history", id: created.id }) as {
      pages: AuthoredRevision[];
    };
    expect(
      owner.pages.map(({ revision, actorId, reason }) => ({ revision, actorId, reason })),
    ).toEqual([
      { revision: 2, actorId: "owner", reason: "Clarify <scope>" },
      { revision: 1, actorId: "editor", reason: undefined },
    ]);
    // A revision without a reason has no reason field at all.
    expect(owner.pages[1]).not.toHaveProperty("reason");

    for (const actor of [EDITOR, READER]) {
      const { pages } = read(actor, { op: "history", id: created.id }) as {
        pages: AuthoredRevision[];
      };
      expect(pages).toHaveLength(2);
      for (const page of pages) {
        expect(page).not.toHaveProperty("actorId");
        expect(page).not.toHaveProperty("reason");
      }
    }
  });

  it("never adds authorship to a get or a list, even for the owner", () => {
    const created = seed();
    write(OWNER, patch(created.id, 1, { markdown: "v2", reason: "Synthetic reason" }));
    const { page } = read(OWNER, { op: "get", id: created.id }) as { page: object };
    const { pages } = read(OWNER, { op: "list" }) as { pages: object[] };
    for (const value of [page, ...pages]) {
      expect(value).not.toHaveProperty("actorId");
      expect(value).not.toHaveProperty("reason");
    }
  });

  it("bounds a reason at the store's 500 characters", () => {
    const created = seed();
    expect(() =>
      write(OWNER, patch(created.id, 1, { markdown: "v2", reason: "r".repeat(501) })),
    ).toThrow(/AUTHORED_INVALID/);
    expect(
      write(OWNER, patch(created.id, 1, { markdown: "v2", reason: "r".repeat(500) })).page.revision,
    ).toBe(2);
  });
});

describe("bounds", () => {
  it("returns every revision of a short history", () => {
    const created = seed();
    let revision = 1;
    for (let i = 0; i < 3; i++)
      revision = write(OWNER, patch(created.id, revision, { markdown: `v${i}` })).page.revision;
    expect(
      (read(OWNER, { op: "history", id: created.id }) as { pages: unknown[] }).pages,
    ).toHaveLength(4);
  });

  it("pages an owner's list past resultMax by namespace and slug, with no repeats", () => {
    // Two namespaces, created out of order, so the cursor has to cross one.
    const total = 2 * 1000 + 250;
    for (let i = total - 1; i >= 0; i--) {
      const ns = i % 2 === 0 ? "decisions" : "notes";
      write(OWNER, create({ namespace: ns, slug: `r-${String(i).padStart(5, "0")}` }));
    }
    const seen: string[] = [];
    let after: string | undefined;
    let calls = 0;
    do {
      const result = read(OWNER, { op: "list", ...(after ? { after } : {}) }) as {
        pages: AuthoredRevision[];
        nextCursor?: string;
      };
      expect(result.pages.length).toBeLessThanOrEqual(1000);
      seen.push(...result.pages.map((p) => `${p.namespace}/${p.slug}`));
      after = result.nextCursor;
      calls++;
    } while (after && calls < 10);
    expect(calls).toBe(3);
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    expect(seen).toEqual([...seen].sort());

    // Filters hold across pages, and a list that fits has no cursor.
    const notes = read(OWNER, { op: "list", namespace: "notes" }) as { nextCursor?: string };
    expect(notes.nextCursor).toBe("notes/r-01999");
    const rest = read(OWNER, { op: "list", namespace: "notes", after: notes.nextCursor! });
    expect(rest).toEqual({ pages: expect.any(Array) });
    expect((rest as { pages: unknown[] }).pages).toHaveLength(125);
  });

  it("keeps the cursor the owner's and checks its shape", () => {
    seed();
    expect(() => read(EDITOR, { op: "list", after: "decisions/a" })).toThrow(/AUTHORED_FORBIDDEN/);
    for (const after of ["", "decisions", "a/b/c", "Decisions/a", "x/'--"])
      expect(() => read(OWNER, { op: "list", after })).toThrow(/AUTHORED_INVALID/);
    expect(() => read(OWNER, { op: "get", id: "x", after: "a/b" })).toThrow(/AUTHORED_INVALID/);
    // A non-owner list stays capped with no cursor, as before.
    expect(read(EDITOR, { op: "list" })).toEqual({ pages: [expect.any(Object)] });
  });

  it("refuses oversized input before touching storage", () => {
    expect(() => write(OWNER, create({ markdown: "x".repeat(65537) }))).toThrow(/AUTHORED_INVALID/);
    expect(counts(db).pages).toBe(0);
  });
});

describe("disabled module", () => {
  it("refuses reads and writes", () => {
    expect(() => applyAuthoredCommand(db, OWNER, create(), false)).toThrow(/AUTHORED_FORBIDDEN/);
    expect(() => readAuthored(db, OWNER, { op: "list" }, false)).toThrow(/AUTHORED_FORBIDDEN/);
    expect(counts(db).pages).toBe(0);
  });
});
