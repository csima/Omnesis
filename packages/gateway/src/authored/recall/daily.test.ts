// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readPageRow } from "../store/repository.js";
import {
  authoredItemId,
  buildDailyCommand,
  collectDayItems,
  createDailyRunner,
  documentItemId,
  renderJournal,
} from "./daily.js";
import {
  DIGEST_MARKER,
  recallDigestEngine,
  type RecallDigestEngine,
  type RecallItem,
} from "./digest-port.js";
import { createRecallService } from "./service.js";
import { applyRecallCommand, listRecallProposals, readDailyStatus } from "./store.js";
import { OWNER, archivePage, insertDoc, recallDb, removeSource, seedPage } from "./test-utils.js";
import { addDays, dayWindow, latestCompletedDay, localDay, parseDay } from "./time.js";
import { RECALL_LIMITS } from "./types.js";
import type { Db } from "../../data/types.js";

const DAY = "2026-12-20";
const IN_DAY = Date.UTC(2026, 11, 20, 10);

beforeEach(() => {
  vi.stubEnv("OMNESIS_AUTHORED", "1");
  vi.stubEnv("OMNESIS_AUTHORED_RECALL", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("days and windows", () => {
  it("parses real dates only", () => {
    expect(parseDay("2026-02-28")).toEqual({ year: 2026, month: 2, day: 28 });
    expect(parseDay("2026-02-29")).toBeUndefined();
    expect(parseDay("2026-2-28")).toBeUndefined();
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("gives DST days their real length", () => {
    const spring = dayWindow("2026-03-08", "America/New_York");
    expect(spring.endMs - spring.startMs).toBe(23 * 3_600_000);
    const autumn = dayWindow("2026-11-01", "America/New_York");
    expect(autumn.endMs - autumn.startMs).toBe(25 * 3_600_000);
    expect(dayWindow(DAY, "UTC")).toEqual({
      startMs: Date.UTC(2026, 11, 20),
      endMs: Date.UTC(2026, 11, 21),
    });
  });

  it("names the latest completed local day", () => {
    const at = Date.UTC(2026, 11, 21, 3); // 22:00 on the 20th, five hours behind UTC
    expect(localDay(at, "America/New_York")).toBe("2026-12-20");
    expect(latestCompletedDay(at, "America/New_York")).toBe("2026-12-19");
    expect(latestCompletedDay(at, "UTC")).toBe("2026-12-20");
  });
});

describe("collecting a day", () => {
  it("reads the day's active pages and readable documents, nothing else", () => {
    const db = recallDb();
    const note = seedPage(
      db,
      { namespace: "team", slug: "plan", title: "Plan", markdown: "Fictional plan." },
      IN_DAY,
    );
    const journal = seedPage(
      db,
      { namespace: "journal", slug: DAY, kind: "journal", occurredOn: DAY, title: "My day" },
      Date.UTC(2026, 11, 22),
    );
    seedPage(db, { namespace: "team", slug: "elsewhere" }, Date.UTC(2026, 11, 19, 10));
    const archived = seedPage(db, { namespace: "team", slug: "gone" }, IN_DAY);
    archivePage(db, archived, IN_DAY);
    insertDoc(db, {
      id: "doc-a",
      createdAt: "2026-12-20T08:00:00.000Z",
      sourceId: "fixture-notes",
    });
    insertDoc(db, { id: "doc-b", createdAt: "2026-12-21T08:00:00.000Z" });
    insertDoc(db, { id: "doc-c", createdAt: "2026-12-20T09:00:00.000Z", sourceId: "fixture-mail" });
    removeSource(db, "fixture-mail");

    const { items, refs } = collectDayItems(db, DAY, "UTC");
    expect(items.map((item) => item.id).sort()).toEqual(
      [authoredItemId(note.id, 1), authoredItemId(journal.id, 1), documentItemId("doc-a")].sort(),
    );
    expect(items.find((i) => i.id === authoredItemId(journal.id, 1))).toMatchObject({
      source: "journal",
      kind: "journal",
    });
    expect(items.find((i) => i.id === documentItemId("doc-a"))).toMatchObject({
      source: "fixture-notes",
      kind: "document",
    });
    expect(refs.get(documentItemId("doc-a"))).toEqual({
      source: "document",
      documentId: "doc-a",
      contentHash: "hash-doc-a",
    });
    // A journal page dated today but edited later still sits inside the window.
    const at = items.find((i) => i.id === authoredItemId(journal.id, 1))!.timestamp;
    expect(at).toBeLessThan(Date.UTC(2026, 11, 21));
  });
});

describe("a day's documents", () => {
  /** Registers `sourceId` in the source registry as a source of `type`. */
  function registerSource(db: Db, sourceId: string, type: string): void {
    db.prepare(
      "INSERT OR IGNORE INTO devices (id, name, kind, paired_at) VALUES ('dev-fixture', 'Fixture', 'desktop', 1)",
    ).run();
    db.prepare(
      "INSERT INTO sources (id, type, account_id, device_id, created_at, updated_at) VALUES (?, ?, 'fixture-account', 'dev-fixture', 1, 1)",
    ).run(sourceId, type);
  }

  it("holds rows to the exact window before the limit, so a busy day before cannot starve it", () => {
    const db = recallDb();
    const busy = db.transaction(() => {
      for (let i = 0; i < RECALL_LIMITS.dayDocumentsMax * 3 + 5; i += 1) {
        const at = new Date(Date.UTC(2026, 11, 19, 1) + i * 60_000).toISOString();
        insertDoc(db, { id: `prior-${String(i).padStart(4, "0")}`, createdAt: at });
      }
    });
    busy();
    insertDoc(db, { id: "doc-late", createdAt: "2026-12-20T22:00:00.000Z" });
    // Offset spellings name the instant, not the text: 23:00Z on the 20th is
    // inside, 01:30Z on the 21st is not.
    insertDoc(db, { id: "doc-east", createdAt: "2026-12-21T01:00:00+02:00" });
    insertDoc(db, { id: "doc-west", createdAt: "2026-12-20T20:30:00-05:00" });

    const { items } = collectDayItems(db, DAY, "UTC");
    expect(items.map((item) => item.id)).toEqual([
      documentItemId("doc-late"),
      documentItemId("doc-east"),
    ]);
  });

  it("reads only a bounded prefix of each document's text", () => {
    const db = recallDb();
    insertDoc(db, {
      id: "doc-long",
      createdAt: "2026-12-20T08:00:00.000Z",
      content: "word ".repeat(RECALL_LIMITS.dayItemTextMax),
    });
    const [item] = collectDayItems(db, DAY, "UTC").items;
    expect(item?.text).toHaveLength(RECALL_LIMITS.dayItemTextMax);
  });

  it("labels an opaque source id with its registered type, so the digest leaves out a sensitive provider", () => {
    const db = recallDb();
    registerSource(db, "src-7f3a91", "apple-health");
    registerSource(db, "src-02bc44", "fixture-notes");
    insertDoc(db, {
      id: "doc-steps",
      sourceId: "src-7f3a91",
      title: "Daily summary",
      content: "I prefer walking to the office in the morning.",
      createdAt: "2026-12-20T07:00:00.000Z",
    });
    insertDoc(db, {
      id: "doc-note",
      sourceId: "src-02bc44",
      title: "Trip notes",
      content: "I prefer trains to planes.",
      createdAt: "2026-12-20T09:00:00.000Z",
    });

    const { items } = collectDayItems(db, DAY, "UTC");
    expect(items.find((i) => i.id === documentItemId("doc-steps"))?.source).toBe(
      "apple-health src-7f3a91",
    );
    expect(items.find((i) => i.id === documentItemId("doc-note"))?.source).toBe(
      "fixture-notes src-02bc44",
    );
    const digest = recallDigestEngine.buildDay(DAY, items);
    expect(digest.entries.map((entry) => entry.id)).toEqual([documentItemId("doc-note")]);
  });
});

describe("query plans", () => {
  /** Every statement a call prepares, with the plan SQLite chose for it. */
  function plans(db: Db, call: (db: Db) => unknown): Array<{ sql: string; plan: string }> {
    const seen: string[] = [];
    const spy = new Proxy(db, {
      get(target, key, receiver) {
        if (key === "prepare")
          return (sql: string) => {
            seen.push(sql);
            return target.prepare(sql);
          };
        const value: unknown = Reflect.get(target, key, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    call(spy);
    return seen.map((sql) => ({
      sql,
      plan: db
        .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...new Array<null>((sql.match(/\?/g) ?? []).length).fill(null))
        .map((row) => row.detail)
        .join(" | "),
    }));
  }

  it("reads a day's documents through the creation index, never a corpus scan", () => {
    const db = recallDb();
    insertDoc(db, { id: "doc-a", createdAt: "2026-12-20T08:00:00.000Z" });
    const { startMs, endMs } = dayWindow(DAY, "UTC");
    const read = plans(db, (spy) => collectDayItems(spy, DAY, "UTC"));
    const documents = read.filter((p) => /FROM documents/.test(p.sql));
    expect(documents.length).toBeGreaterThan(0);
    for (const { plan } of documents) {
      expect(plan).not.toMatch(/SCAN documents(?! USING)/);
    }
    expect(documents[0]?.plan).toMatch(/idx_documents_source_created_at/);
    // Only a bounded prefix of the text is selected, never the whole content.
    expect(documents[0]?.sql).toMatch(/substr\(d\.content, 1, \?\)/);
    expect(endMs - startMs).toBe(86_400_000);
  });

  it("answers whether recall wrote a page with an index lookup", () => {
    const db = recallDb();
    const plan = db
      .prepare<[], { detail: string }>(
        "EXPLAIN QUERY PLAN SELECT 1 FROM authored_recall_digests d WHERE d.journal_page_id = 'x'",
      )
      .all()
      .map((row) => row.detail)
      .join(" | ");
    expect(plan).toMatch(/idx_authored_recall_digests_page/);
  });
});

describe("rendering the journal page", () => {
  it("marks the page, escapes markup and stays within budget", () => {
    const out = renderJournal(DAY, "UTC", [
      {
        title: "A *bold* [link]",
        summary: "line one\nline <two>",
        timestamp: IN_DAY,
        source: "authored",
      },
    ]);
    expect(out.startsWith(DIGEST_MARKER)).toBe(true);
    expect(out).toContain(
      "- 10:00 **A \\*bold\\* \\[link\\]** — line one line \\<two\\> _(authored)_",
    );
    const many = Array.from({ length: 2000 }, (_, i) => ({
      title: `Entry ${i}`,
      summary: "x".repeat(100),
      timestamp: IN_DAY,
      source: "authored",
    }));
    const long = renderJournal(DAY, "UTC", many);
    expect(long.length).toBeLessThanOrEqual(60_000);
    expect(long).toMatch(/…and \d+ more$/);
  });
});

describe("building the daily command", () => {
  it("maps engine evidence ids to refs and drops anything it cannot cite", () => {
    const db = recallDb();
    const page = seedPage(
      db,
      { namespace: "team", slug: "tea", title: "Tea", markdown: "I prefer green tea." },
      IN_DAY,
    );
    const known = seedPage(
      db,
      { namespace: "memory", slug: "fact-known", kind: "fact", title: "Known" },
      Date.UTC(2026, 11, 1),
    );
    const seen: RecallItem[][] = [];
    const engine: RecallDigestEngine = {
      buildDay(day, items) {
        seen.push([...items]);
        const base = recallDigestEngine.buildDay(day, items);
        return {
          ...base,
          entries: [
            ...base.entries,
            { id: "memory:x:1", title: "x", summary: "", timestamp: IN_DAY, source: "memory" },
          ],
          suggestions: [
            {
              id: "digest:preference:aaaaaaaaaaaaaaaa",
              kind: "preference",
              title: "Prefers green tea",
              markdown: "Prefers green tea.",
              evidence: [authoredItemId(page.id, 1), "memory:x:1"],
            },
            {
              id: "digest:fact:bbbbbbbbbbbbbbbb",
              kind: "fact",
              title: "Uncited",
              markdown: "Uncited.",
              evidence: [`memory:${known.id}:1`],
            },
          ],
        };
      },
    };
    const command = buildDailyCommand(db, DAY, "UTC", engine);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.some((item) => item.id === `memory:${known.id}:1`)).toBe(true);
    expect(command.itemCount).toBe(1);
    expect(command.sources).toEqual([{ source: "authored", pageId: page.id, revision: 1 }]);
    expect(command.proposals).toEqual([
      expect.objectContaining({
        id: "digest:preference:aaaaaaaaaaaaaaaa",
        evidence: [{ source: "authored", pageId: page.id, revision: 1 }],
      }),
    ]);
    expect(command.journal?.markdown).toContain("Tea");
  });

  it("writes no page for an empty day", () => {
    const db = recallDb();
    const command = buildDailyCommand(db, DAY, "UTC");
    expect(command).toMatchObject({ journal: null, itemCount: 0, proposals: [], sources: [] });
  });
});

describe("the daily runner and on-read digest", () => {
  it("runs one digest per day at a time", async () => {
    const db = recallDb();
    let calls = 0;
    const runner = createDailyRunner({
      db,
      write: async (command) => {
        calls++;
        const result = applyRecallCommand(db, OWNER, command, () => IN_DAY, true);
        if (!("daily" in result)) throw new Error("expected daily");
        return result.daily;
      },
    });
    const [a, b] = await Promise.all([runner.run(DAY, "UTC"), runner.run(DAY, "UTC")]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);
  });

  it("writes yesterday's journal on the first read once the owner opted in, and never cites it back", async () => {
    const db = recallDb();
    const now = Date.UTC(2026, 11, 21, 9);
    seedPage(
      db,
      {
        namespace: "team",
        slug: "walk",
        title: "Morning walk",
        markdown: "Walked by the fictional river.",
      },
      IN_DAY,
    );
    const service = createRecallService({
      db,
      write: async (actor, command) => applyRecallCommand(db, actor, command, () => now, true),
      now: () => now,
      defaultTimeZone: () => "UTC",
    });

    // Off by default: reads write nothing.
    await service.query({ op: "search", text: "river" });
    expect(readDailyStatus(db, DAY)).toBeUndefined();
    expect(await service.query({ op: "daily" })).toEqual({
      daily: { date: DAY, status: "disabled", proposalIds: [], itemCount: 0 },
    });

    await service.command({ op: "settings", requestId: randomUUID(), daily: true });
    const result = (await service.query({ op: "search", text: "river" })) as {
      daily?: { status: string; journalPageId?: string };
    };
    expect(result.daily).toMatchObject({ status: "written", journalPageId: expect.any(String) });
    const page = readPageRow(db, result.daily!.journalPageId!)!;
    expect(page.namespace).toBe("journal");

    // Never searched (it restates sources that may be withdrawn later), and
    // never digested again as a source.
    const again = (await service.query({ op: "search", text: "river" })) as {
      hits: Array<{ ref: { pageId?: string }; citable: boolean }>;
    };
    expect(again.hits.some((h) => h.ref.pageId === page.id)).toBe(false);
    expect(again.hits.length).toBeGreaterThan(0);
    expect(collectDayItems(db, DAY, "UTC").items.some((item) => item.id.includes(page.id))).toBe(
      false,
    );
    expect(listRecallProposals(db, {}, 10)).toEqual([]);
  });

  it("lets the owner digest a past day explicitly, within bounds", async () => {
    const db = recallDb();
    const now = Date.UTC(2026, 11, 21, 9);
    const service = createRecallService({
      db,
      write: async (actor, command) => applyRecallCommand(db, actor, command, () => now, true),
      now: () => now,
      defaultTimeZone: () => "UTC",
    });
    await expect(
      service.command({ op: "digest", requestId: randomUUID(), date: "2026-12-21" }),
    ).rejects.toMatchObject({
      code: "AUTHORED_INVALID",
    });
    await expect(
      service.command({ op: "digest", requestId: randomUUID(), date: "2026-10-01" }),
    ).rejects.toMatchObject({
      code: "AUTHORED_INVALID",
    });
    expect(
      await service.command({ op: "digest", requestId: randomUUID(), date: "2026-12-15" }),
    ).toMatchObject({
      daily: { date: "2026-12-15", status: "empty" },
    });
  });
});
