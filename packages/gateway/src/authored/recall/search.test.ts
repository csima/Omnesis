// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KNOWLEDGE_SOURCE_ID } from "../../brain/knowledge/source-meta.js";
import { revalidateEvidence } from "./evidence.js";
import { OWNER_VIEWER, queryTerms, searchAuthoredPages, snippet, termScore } from "./pages.js";
import { createRecallService, fuseHits } from "./service.js";
import { documentEvidence, documentHits, type RecallDocumentSearch } from "./sources.js";
import { applyRecallCommand } from "./store.js";
import {
  OWNER,
  archivePage,
  insertDoc,
  patchPage,
  recallDb,
  removeSource,
  seedPage,
} from "./test-utils.js";
import type { RecallHit, RecallScope } from "./types.js";
import type { Db } from "../../data/types.js";

const ALL: ReadonlySet<RecallScope> = new Set(["memory", "journal", "sources"]);
const NOW = Date.UTC(2026, 11, 22, 12);

beforeEach(() => {
  vi.stubEnv("OMNESIS_AUTHORED", "1");
  vi.stubEnv("OMNESIS_AUTHORED_RECALL", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function search(
  db: Db,
  text: string,
  viewer = OWNER_VIEWER,
  extra: Partial<Parameters<typeof searchAuthoredPages>[2]> = {},
) {
  return searchAuthoredPages(db, viewer, {
    terms: queryTerms(text),
    scopes: ALL,
    limit: 20,
    ...extra,
  });
}

function fakeDocuments(ids: string[]): RecallDocumentSearch & { calls: number } {
  const fake = {
    calls: 0,
    async search() {
      fake.calls++;
      return ids.map((documentId) => ({ documentId }));
    },
  };
  return fake;
}

describe("query terms, scoring and snippets", () => {
  it("normalizes terms and bounds them", () => {
    expect(queryTerms("Lunch, LUNCH and a b c — Café!")).toEqual(["lunch", "and", "café"]);
    expect(queryTerms("one two three four five six seven eight nine ten")).toHaveLength(8);
    expect(queryTerms("? !")).toEqual([]);
  });

  it("weighs titles and rewards matching every term", () => {
    expect(termScore("Garden plan", "", ["garden"])).toBeGreaterThan(
      termScore("Plan", "garden", ["garden"]),
    );
    expect(termScore("x", "garden plan", ["garden", "plan"])).toBeGreaterThan(
      termScore("x", "garden", ["garden", "plan"]),
    );
    expect(termScore("x", "y", ["garden"])).toBe(0);
  });

  it("windows long text around the first match", () => {
    const text = `${"filler ".repeat(100)}needle ${"tail ".repeat(100)}`;
    const out = snippet(text, ["needle"]);
    expect(out.length).toBeLessThanOrEqual(280);
    expect(out).toContain("needle");
    expect(out.startsWith("…")).toBe(true);
  });
});

describe("authored search", () => {
  it("finds active pages in the owner's scopes and never an archived one", () => {
    const db = recallDb();
    seedPage(db, {
      namespace: "memory",
      slug: "fact-orchard",
      kind: "fact",
      title: "Orchard watering",
      markdown: "Water the fictional orchard weekly.",
    });
    seedPage(db, {
      namespace: "journal",
      slug: "2026-12-20",
      kind: "journal",
      occurredOn: "2026-12-20",
      title: "Orchard day",
      markdown: "Pruned the orchard.",
    });
    const gone = seedPage(db, {
      namespace: "memory",
      slug: "note-orchard-old",
      kind: "note",
      title: "Orchard (old)",
      markdown: "orchard",
    });
    archivePage(db, gone, NOW);

    const hits = search(db, "orchard");
    expect(hits.map((h) => h.scope).sort()).toEqual(["journal", "memory"]);
    expect(hits.every((h) => h.citable)).toBe(true);
    expect(hits.find((h) => h.scope === "journal")).toMatchObject({
      kind: "journal",
      occurredOn: "2026-12-20",
    });
    expect(
      search(db, "orchard", OWNER_VIEWER, { scopes: new Set(["memory"]) }).map((h) => h.scope),
    ).toEqual(["memory"]);
    expect(search(db, "orchard", OWNER_VIEWER, { kind: "fact" })).toHaveLength(1);
    expect(search(db, "orchard", OWNER_VIEWER, { from: "2026-12-21" })).toEqual([]);
  });

  it("narrows by scope and day and ranks titles before the candidate cap", () => {
    const db = recallDb();
    const OLD = Date.UTC(2024, 2, 5, 12);
    const exact = seedPage(
      db,
      {
        namespace: "memory",
        slug: "fact-orchard",
        kind: "fact",
        title: "Orchard",
        markdown: "Kept.",
      },
      OLD,
    );
    const quiet = seedPage(
      db,
      {
        namespace: "memory",
        slug: "note-shed",
        kind: "note",
        title: "Shed",
        markdown: "By the orchard.",
      },
      OLD,
    );
    // More newer matches than the cap, each naming the term in its title and body.
    for (let i = 0; i < 450; i++) {
      const day = `2026-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`;
      seedPage(
        db,
        {
          namespace: "journal",
          slug: `${day}-${i}`,
          kind: "journal",
          occurredOn: day,
          title: `Orchard rounds ${i}`,
          markdown: "Walked the orchard, then the orchard again.",
        },
        NOW - i * 1000,
      );
    }
    const id = (hit: RecallHit) => (hit.ref as { pageId: string }).pageId;
    // An exact title comes first, however old.
    expect(id(search(db, "orchard")[0]!)).toBe(exact.id);
    // A narrower scope or day reaches a page the newest 400 would have hidden.
    const memory = search(db, "orchard", OWNER_VIEWER, { scopes: new Set(["memory"]) });
    expect(memory.map(id)).toEqual([exact.id, quiet.id]);
    const day = search(db, "orchard", OWNER_VIEWER, { from: "2024-03-05", to: "2024-03-05" });
    expect(day.map(id).sort()).toEqual([exact.id, quiet.id].sort());
    expect(search(db, "orchard", OWNER_VIEWER, { to: "2023-12-31" })).toEqual([]);
    const journal = search(db, "orchard", OWNER_VIEWER, {
      scopes: new Set(["journal"]),
      limit: 500,
    });
    expect(journal).toHaveLength(400);
    expect(journal.every((hit) => hit.scope === "journal")).toBe(true);
  });

  it("shows a non-owner only shared pages in namespaces it holds", () => {
    const db = recallDb();
    seedPage(db, { namespace: "team", slug: "shared-orchard", title: "Orchard rota" });
    seedPage(db, {
      namespace: "memory",
      slug: "fact-orchard",
      title: "Private orchard fact",
      kind: "fact",
    });
    const ownerOnly = seedPage(db, {
      namespace: "team",
      slug: "owner-orchard",
      title: "Orchard owner note",
      visibility: "owner",
    });
    seedPage(db, { namespace: "other", slug: "other-orchard", title: "Orchard elsewhere" });

    const agent = { owner: false, namespaces: ["team", "memory"] };
    expect(search(db, "orchard", agent).map((h) => h.slug)).toEqual(["shared-orchard"]);
    expect(search(db, "orchard", { owner: false, namespaces: [] })).toEqual([]);
    expect(search(db, "orchard")).toHaveLength(4);
    // Evidence follows the same rule.
    const ref = { source: "authored" as const, pageId: ownerOnly.id, revision: 1 };
    expect(revalidateEvidence(db, [ref], agent)[0]?.status).toBe("withdrawn");
    expect(revalidateEvidence(db, [ref], OWNER_VIEWER)[0]?.status).toBe("current");
  });

  it("filters by kind, reading pages written before kinds as decisions", () => {
    const db = recallDb();
    seedPage(db, { namespace: "team", slug: "plain-orchard", title: "Orchard plain" });
    seedPage(db, { namespace: "team", slug: "fact-orchard", title: "Orchard fact", kind: "fact" });
    expect(search(db, "orchard", { owner: false, namespaces: ["team"] })).toMatchObject([
      { kind: "decision" },
    ]);
    expect(search(db, "orchard", OWNER_VIEWER, { kind: "fact" })).toMatchObject([{ kind: "fact" }]);
    expect(search(db, "orchard", OWNER_VIEWER, { kind: "decision" })).toHaveLength(1);
    expect(search(db, "orchard", OWNER_VIEWER, { kind: "person" })).toEqual([]);
  });

  it("marks recall's own pages as not citable", () => {
    const db = recallDb();
    const source = seedPage(db, { namespace: "team", slug: "harvest", title: "Harvest" });
    const proposed = applyRecallCommand(
      db,
      OWNER,
      {
        op: "propose",
        requestId: randomUUID(),
        kind: "fact",
        title: "Harvest is in October",
        markdown: "The fictional harvest is in October.",
        evidence: [{ source: "authored", pageId: source.id, revision: 1 }],
      },
      () => NOW,
      true,
    );
    if (!("proposal" in proposed)) throw new Error("expected a proposal");
    applyRecallCommand(
      db,
      OWNER,
      { op: "accept", requestId: randomUUID(), id: proposed.proposal.id },
      () => NOW,
      true,
    );
    const hits = search(db, "harvest");
    expect(hits.find((h) => h.namespace === "memory")?.citable).toBe(false);
    expect(hits.find((h) => h.namespace === "team")?.citable).toBe(true);
  });

  it("never searches a daily recap", () => {
    const db = recallDb();
    const daily = applyRecallCommand(
      db,
      OWNER,
      {
        op: "daily",
        day: "2026-12-19",
        timeZone: "UTC",
        journal: { title: "Daily summary 2026-12-19", markdown: "Harvest notes from a source." },
        sources: [],
        itemCount: 1,
        proposals: [],
      },
      () => NOW,
      true,
    );
    if (!("daily" in daily)) throw new Error("expected a recap");
    expect(daily.daily.journalPageId).toBeTruthy();
    seedPage(db, { namespace: "team", slug: "harvest", title: "Harvest" });
    expect(search(db, "harvest").map((h) => h.namespace)).toEqual(["team"]);
  });
});

describe("corpus hits and document evidence", () => {
  it("keeps readable owner documents and drops removed and generated ones", () => {
    const db = recallDb();
    insertDoc(db, { id: "doc-ok", title: "Seed catalogue", content: "Order heirloom seeds." });
    insertDoc(db, { id: "doc-removed", sourceId: "fixture-mail" });
    insertDoc(db, { id: "doc-knowledge", sourceId: KNOWLEDGE_SOURCE_ID });
    removeSource(db, "fixture-mail");

    const hits = documentHits(
      db,
      [
        { documentId: "doc-ok" },
        { documentId: "doc-removed" },
        { documentId: "doc-knowledge" },
        { documentId: "missing" },
        { documentId: "doc-ok" },
      ],
      ["seeds"],
    );
    expect(hits).toEqual([
      expect.objectContaining({
        ref: { source: "document", documentId: "doc-ok", contentHash: "hash-doc-ok" },
        scope: "sources",
        citable: true,
        snippet: "Order heirloom seeds.",
      }),
    ]);
    expect(
      documentEvidence(db, { source: "document", documentId: "doc-ok", contentHash: "other" })
        .status,
    ).toBe("changed");
    expect(
      documentEvidence(db, {
        source: "document",
        documentId: "doc-removed",
        contentHash: "hash-doc-removed",
      }).status,
    ).toBe("withdrawn");
    expect(
      documentEvidence(db, {
        source: "document",
        documentId: "doc-knowledge",
        contentHash: "hash-doc-knowledge",
      }).status,
    ).toBe("withdrawn");
    // Only the owner reads the corpus.
    expect(
      revalidateEvidence(
        db,
        [{ source: "document", documentId: "doc-ok", contentHash: "hash-doc-ok" }],
        {
          owner: false,
          namespaces: ["team"],
        },
      )[0]?.status,
    ).toBe("withdrawn");
  });
});

describe("fusion", () => {
  const hit = (id: string, updatedAt = 0): RecallHit => ({
    ref: { source: "authored", pageId: id, revision: 1 },
    scope: "memory",
    title: id,
    snippet: "",
    score: 0,
    updatedAt,
    citable: true,
  });

  it("interleaves lanes by rank, merges repeats and is deterministic", () => {
    const fused = fuseHits(
      [
        [hit("a"), hit("b")],
        [hit("c"), hit("a")],
      ],
      10,
    );
    expect(fused.map((h) => (h.ref as { pageId: string }).pageId)).toEqual(["a", "c", "b"]);
    expect(
      fuseHits([[hit("x", 1)], [hit("y", 2)]], 10).map((h) => (h.ref as { pageId: string }).pageId),
    ).toEqual(["y", "x"]);
    expect(fuseHits([[hit("a"), hit("b")]], 1)).toHaveLength(1);
  });
});

describe("recall service search", () => {
  function service(db: Db, documents?: RecallDocumentSearch) {
    return createRecallService({
      db,
      write: async (actor, command) => applyRecallCommand(db, actor, command, () => NOW, true),
      ...(documents ? { documents } : {}),
      now: () => NOW,
      defaultTimeZone: () => "UTC",
    });
  }

  it("searches Memory, Journal and the corpus together and reports each scope", async () => {
    const db = recallDb();
    seedPage(db, {
      namespace: "memory",
      slug: "fact-compost",
      title: "Compost ratio",
      markdown: "Three parts brown.",
    });
    insertDoc(db, {
      id: "doc-compost",
      title: "Compost guide",
      content: "Compost needs air.",
      createdAt: "2026-12-18T10:00:00.000Z",
    });
    const docs = fakeDocuments(["doc-compost"]);
    const result = (await service(db, docs).query({ op: "search", text: "compost" })) as {
      hits: RecallHit[];
      sources: Record<string, string>;
    };
    expect(result.sources).toEqual({ memory: "ok", journal: "ok", sources: "ok" });
    expect(result.hits.map((h) => h.scope).sort()).toEqual(["memory", "sources"]);

    const ranged = (await service(db, docs).query({
      op: "search",
      text: "compost",
      from: "2026-12-19",
    })) as {
      hits: RecallHit[];
    };
    expect(ranged.hits.map((h) => h.scope)).toEqual(["memory"]);

    const kinded = (await service(db, docs).query({
      op: "search",
      text: "compost",
      kind: "fact",
    })) as {
      sources: Record<string, string>;
    };
    expect(kinded.sources.sources).toBe("skipped");

    const none = (await service(db).query({ op: "search", text: "compost" })) as {
      sources: Record<string, string>;
    };
    expect(none.sources.sources).toBe("unavailable");
  });

  it("degrades to unavailable when the corpus search fails", async () => {
    const db = recallDb();
    const failing: RecallDocumentSearch = {
      search: () => Promise.reject(new Error("index offline")),
    };
    const result = (await service(db, failing).query({ op: "search", text: "compost" })) as {
      sources: Record<string, string>;
    };
    expect(result.sources.sources).toBe("unavailable");
  });

  it("refuses from after to, and everything when recall is disabled", async () => {
    const db = recallDb();
    await expect(
      service(db).query({ op: "search", text: "compost", from: "2026-12-20", to: "2026-12-19" }),
    ).rejects.toMatchObject({ code: "AUTHORED_INVALID" });
    vi.stubEnv("OMNESIS_AUTHORED_RECALL", "0");
    await expect(service(db).query({ op: "capabilities" })).rejects.toMatchObject({
      code: "AUTHORED_FORBIDDEN",
    });
  });

  it("reports capabilities", async () => {
    const result = (await service(recallDb()).query({ op: "capabilities" })) as {
      capabilities: Record<string, unknown>;
    };
    expect(result.capabilities).toMatchObject({ version: 1, sourcesAvailable: false });
    expect(result.capabilities).not.toHaveProperty("typedRecords");
  });

  it("revalidates evidence on request", async () => {
    const db = recallDb();
    const page = seedPage(db, { namespace: "team", slug: "fence" });
    patchPage(db, page, "Mended the fictional fence.", NOW);
    const result = (await service(db).query({
      op: "evidence",
      refs: [
        { source: "authored", pageId: page.id, revision: 1 },
        { source: "authored", pageId: page.id, revision: 2 },
      ],
    })) as { evidence: Array<{ status: string }> };
    expect(result.evidence.map((e) => e.status)).toEqual(["changed", "current"]);
  });
});
