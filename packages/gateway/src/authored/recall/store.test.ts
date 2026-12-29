// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { AuthoredError } from "../domain/errors.js";
import { readPageRow } from "../store/repository.js";
import {
  applyRecallCommand,
  dailySlug,
  derivedRequestId,
  listRecallProposals,
  proposalSlug,
  readDailyStatus,
  readRecallSettings,
  type RecallWriterCommand,
  type RecallWriterResult,
} from "./store.js";
import {
  OWNER,
  archivePage,
  breakOwnerVisibility,
  insertDoc,
  patchPage,
  recallDb,
  removeSource,
  seedPage,
} from "./test-utils.js";
import type { RecallEvidenceRef } from "./types.js";
import type { AuthoredActor } from "../domain/types.js";
import type { Db } from "../../data/types.js";

const T0 = Date.UTC(2026, 11, 21, 9);

function run(db: Db, command: RecallWriterCommand, at = T0, actor: AuthoredActor = OWNER) {
  return applyRecallCommand(db, actor, command, () => at, true);
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof AuthoredError ? error.code : `non-authored: ${String(error)}`;
  }
  return undefined;
}

function proposalOf(result: RecallWriterResult) {
  if (!("proposal" in result)) throw new Error("expected a proposal result");
  return result.proposal;
}

function pageOf(result: RecallWriterResult) {
  if (!("page" in result)) throw new Error("expected a page result");
  return result.page;
}

function propose(db: Db, evidence: RecallEvidenceRef[], requestId = randomUUID()) {
  return proposalOf(
    run(db, {
      op: "propose",
      requestId,
      kind: "fact",
      title: "The fictional team meets on Thursdays",
      markdown: "The fictional team holds its review on Thursdays.",
      evidence,
    }),
  );
}

function pageRow(db: Db, id: string) {
  return db
    .prepare<
      [string],
      {
        namespace: string;
        kind: string;
        visibility: string;
        metadata: string;
        occurred_on: string | null;
      }
    >("SELECT namespace, kind, visibility, metadata, occurred_on FROM authored_pages WHERE id = ?")
    .get(id)!;
}

describe("recall store: guards", () => {
  it("refuses when disabled and for any actor but the owner", () => {
    const db = recallDb();
    const settings: RecallWriterCommand = {
      op: "settings",
      requestId: randomUUID(),
      daily: true,
      timeZone: "UTC",
    };
    expect(codeOf(() => applyRecallCommand(db, OWNER, settings, () => T0, false))).toBe(
      "AUTHORED_FORBIDDEN",
    );
    const agent: AuthoredActor = { id: "agent-a", owner: false, namespaces: ["team"], write: true };
    expect(codeOf(() => run(db, settings, T0, agent))).toBe("AUTHORED_FORBIDDEN");
  });

  it("derives a stable, UUID-shaped request id", () => {
    const id = derivedRequestId("authored-recall:daily:2026-12-20");
    expect(id).toBe(derivedRequestId("authored-recall:daily:2026-12-20"));
    expect(id).not.toBe(derivedRequestId("authored-recall:daily:2026-12-21"));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("recall store: settings", () => {
  it("defaults to off in the fallback zone, then keeps what the owner set", () => {
    const db = recallDb();
    expect(readRecallSettings(db, "Europe/Paris")).toEqual({
      daily: false,
      timeZone: "Europe/Paris",
    });
    run(db, { op: "settings", requestId: randomUUID(), daily: true, timeZone: "America/New_York" });
    expect(readRecallSettings(db, "UTC")).toEqual({
      daily: true,
      timeZone: "America/New_York",
      updatedAt: T0,
    });
    expect(
      codeOf(() => run(db, { op: "settings", requestId: randomUUID(), daily: true, timeZone: "" })),
    ).toBe("AUTHORED_INVALID");
  });
});

describe("recall store: propose", () => {
  it("records a pending proposal citing current evidence and replays its request id", () => {
    const db = recallDb();
    const source = seedPage(db, { namespace: "team", slug: "weekly-review" });
    insertDoc(db, { id: "doc-1" });
    const evidence: RecallEvidenceRef[] = [
      { source: "authored", pageId: source.id, revision: source.revision },
      { source: "document", documentId: "doc-1", contentHash: "hash-doc-1" },
    ];
    const requestId = randomUUID();
    const proposal = propose(db, evidence, requestId);
    expect(proposal).toMatchObject({
      status: "pending",
      origin: "owner",
      kind: "fact",
      createdAt: T0,
    });
    expect(proposal.id).toMatch(/^prop_[0-9a-f]{24}$/);
    expect(proposal.evidence.map((e) => e.status)).toEqual(["current", "current"]);

    const again = run(db, {
      op: "propose",
      requestId,
      kind: "fact",
      title: "The fictional team meets on Thursdays",
      markdown: "The fictional team holds its review on Thursdays.",
      evidence,
    });
    expect(again).toMatchObject({ replayed: true, proposal: { id: proposal.id } });
    expect(
      codeOf(() =>
        run(db, {
          op: "propose",
          requestId,
          kind: "fact",
          title: "Different",
          markdown: "Different.",
          evidence,
        }),
      ),
    ).toBe("AUTHORED_CONFLICT");
  });

  it("refuses evidence that is changed, withdrawn, missing or written by recall", () => {
    const db = recallDb();
    const page = seedPage(db, { namespace: "team", slug: "plans" });
    patchPage(db, page, "Revised fictional plans.", T0);
    expect(codeOf(() => propose(db, [{ source: "authored", pageId: page.id, revision: 1 }]))).toBe(
      "AUTHORED_INVALID",
    );
    expect(codeOf(() => propose(db, [{ source: "authored", pageId: "nope", revision: 1 }]))).toBe(
      "AUTHORED_INVALID",
    );
    insertDoc(db, { id: "doc-gone", sourceId: "fixture-mail" });
    removeSource(db, "fixture-mail");
    expect(
      codeOf(() =>
        propose(db, [{ source: "document", documentId: "doc-gone", contentHash: "hash-doc-gone" }]),
      ),
    ).toBe("AUTHORED_INVALID");
    expect(codeOf(() => propose(db, []))).toBe("AUTHORED_INVALID");
  });

  it("never lets recall cite a page it wrote (no self-citation)", () => {
    const db = recallDb();
    const source = seedPage(db, { namespace: "team", slug: "origin" });
    const first = propose(db, [{ source: "authored", pageId: source.id, revision: 1 }]);
    const accepted = pageOf(run(db, { op: "accept", requestId: randomUUID(), id: first.id }));
    expect(
      codeOf(() =>
        propose(db, [{ source: "authored", pageId: accepted.id, revision: accepted.revision }]),
      ),
    ).toBe("AUTHORED_INVALID");
  });
});

describe("recall store: accept", () => {
  it("writes one owner-only Memory page through the authored writer, idempotently", () => {
    const db = recallDb();
    const source = seedPage(db, { namespace: "team", slug: "standup" });
    const proposal = propose(db, [{ source: "authored", pageId: source.id, revision: 1 }]);
    const result = run(db, {
      op: "accept",
      requestId: randomUUID(),
      id: proposal.id,
      title: "Edited fictional title",
    });
    const page = pageOf(result);
    expect(page).toMatchObject({
      namespace: "memory",
      slug: proposalSlug("fact", proposal.id),
      title: "Edited fictional title",
      revision: 1,
    });
    const row = pageRow(db, page.id);
    expect(row.visibility).toBe("owner");
    expect(row.kind).toBe("fact");
    expect(proposalOf(result)).toMatchObject({
      status: "accepted",
      pageId: page.id,
      pageRevision: 1,
      decidedAt: T0,
      title: "Edited fictional title",
    });

    const replay = run(db, { op: "accept", requestId: randomUUID(), id: proposal.id });
    expect(replay).toMatchObject({ replayed: true, page: { id: page.id } });
    expect(
      db.prepare("SELECT count(*) AS n FROM authored_pages WHERE namespace = 'memory'").get(),
    ).toEqual({ n: 1 });
    // Decided rows are immutable, and proposals are never deleted.
    expect(() =>
      db.prepare("UPDATE authored_recall_proposals SET title = 'x' WHERE id = ?").run(proposal.id),
    ).toThrow();
    expect(() =>
      db.prepare("DELETE FROM authored_recall_proposals WHERE id = ?").run(proposal.id),
    ).toThrow();
    // Accepted cannot be rejected; forgetting is archiving the page.
    expect(codeOf(() => run(db, { op: "reject", requestId: randomUUID(), id: proposal.id }))).toBe(
      "AUTHORED_CONFLICT",
    );
  });

  it("marks the proposal stale and refuses when evidence changed or was withdrawn", () => {
    const db = recallDb();
    const page = seedPage(db, { namespace: "team", slug: "budget" });
    const other = seedPage(db, { namespace: "team", slug: "roadmap" });
    const changed = propose(db, [{ source: "authored", pageId: page.id, revision: 1 }]);
    const withdrawn = propose(db, [{ source: "authored", pageId: other.id, revision: 1 }]);
    patchPage(db, page, "A revised fictional budget.", T0);
    archivePage(db, other, T0);

    expect(codeOf(() => run(db, { op: "accept", requestId: randomUUID(), id: changed.id }))).toBe(
      "AUTHORED_CONFLICT",
    );
    expect(codeOf(() => run(db, { op: "accept", requestId: randomUUID(), id: withdrawn.id }))).toBe(
      "AUTHORED_CONFLICT",
    );
    // The withdrawn one is stale too, but no longer listed: its text restates what was withdrawn.
    const stale = listRecallProposals(db, { status: "stale" }, 10);
    expect(stale.map((p) => p.id)).toEqual([changed.id]);
    expect(stale[0]?.staleReason).toMatch(/changed/);
    expect(
      db
        .prepare("SELECT status, stale_reason FROM authored_recall_proposals WHERE id = ?")
        .get(withdrawn.id),
    ).toMatchObject({ status: "stale", stale_reason: expect.stringMatching(/withdrawn/) });
    expect(
      db.prepare("SELECT count(*) AS n FROM authored_pages WHERE namespace = 'memory'").get(),
    ).toEqual({ n: 0 });
    // Stale stays stale.
    expect(codeOf(() => run(db, { op: "accept", requestId: randomUUID(), id: changed.id }))).toBe(
      "AUTHORED_CONFLICT",
    );
  });

  it("refuses a document whose source was removed after the proposal", () => {
    const db = recallDb();
    insertDoc(db, { id: "doc-2", sourceId: "fixture-chat" });
    const proposal = propose(db, [
      { source: "document", documentId: "doc-2", contentHash: "hash-doc-2" },
    ]);
    expect(listRecallProposals(db, { status: "pending" }, 10).map((p) => p.id)).toEqual([
      proposal.id,
    ]);
    removeSource(db, "fixture-chat");
    // Hidden from every read once its source is withdrawn, and never accepted.
    expect(listRecallProposals(db, { status: "pending" }, 10)).toEqual([]);
    expect(listRecallProposals(db, {}, 10)).toEqual([]);
    expect(codeOf(() => run(db, { op: "accept", requestId: randomUUID(), id: proposal.id }))).toBe(
      "AUTHORED_CONFLICT",
    );
  });

  it("rolls the page back when the store does not record it owner-only", () => {
    const db = recallDb();
    breakOwnerVisibility(db);
    const source = seedPage(db, { namespace: "team", slug: "leaky" });
    const proposal = propose(db, [{ source: "authored", pageId: source.id, revision: 1 }]);
    expect(codeOf(() => run(db, { op: "accept", requestId: randomUUID(), id: proposal.id }))).toBe(
      "AUTHORED_FORBIDDEN",
    );
    expect(
      db.prepare("SELECT count(*) AS n FROM authored_pages WHERE namespace = 'memory'").get(),
    ).toEqual({ n: 0 });
    expect(listRecallProposals(db, { status: "pending" }, 10)).toHaveLength(1);
  });

  it("returns not found for an unknown proposal", () => {
    const db = recallDb();
    expect(
      codeOf(() => run(db, { op: "accept", requestId: randomUUID(), id: "prop_missing" })),
    ).toBe("AUTHORED_NOT_FOUND");
  });
});

describe("recall store: reject", () => {
  it("rejects once, replays, and then refuses acceptance", () => {
    const db = recallDb();
    const source = seedPage(db, { namespace: "team", slug: "ideas" });
    const proposal = propose(db, [{ source: "authored", pageId: source.id, revision: 1 }]);
    const first = run(db, {
      op: "reject",
      requestId: randomUUID(),
      id: proposal.id,
      reason: "Not true",
    });
    expect(first).toMatchObject({
      replayed: false,
      proposal: { status: "rejected", rejectReason: "Not true" },
    });
    expect(run(db, { op: "reject", requestId: randomUUID(), id: proposal.id })).toMatchObject({
      replayed: true,
    });
    expect(codeOf(() => run(db, { op: "accept", requestId: randomUUID(), id: proposal.id }))).toBe(
      "AUTHORED_CONFLICT",
    );
  });
});

describe("recall store: daily", () => {
  const DAY = "2026-12-20";
  const journal = {
    title: `Daily summary ${DAY}`,
    markdown: "<!-- omnesis:digest -->\n\n- fictional entry",
  };

  function daily(db: Db, overrides: Partial<Extract<RecallWriterCommand, { op: "daily" }>> = {}) {
    const result = run(db, {
      op: "daily",
      day: DAY,
      timeZone: "UTC",
      journal,
      sources: [],
      itemCount: 1,
      proposals: [],
      ...overrides,
    });
    if (!("daily" in result)) throw new Error("expected a daily result");
    return result;
  }

  it("writes the owner-only journal page once, with its proposals", () => {
    const db = recallDb();
    const source = seedPage(db, { namespace: "team", slug: "retro" });
    const ref: RecallEvidenceRef = { source: "authored", pageId: source.id, revision: 1 };
    const result = daily(db, {
      sources: [ref],
      proposals: [
        {
          id: "digest:fact:0123456789abcdef",
          kind: "fact",
          title: "A fictional fact",
          markdown: "Fact.",
          evidence: [ref],
        },
        {
          id: "digest:fact:fedcba9876543210",
          kind: "fact",
          title: "Uncited",
          markdown: "Fact.",
          evidence: [],
        },
        {
          id: "digest:fact:00000000000000aa",
          kind: "fact",
          title: "Stale source",
          markdown: "Fact.",
          evidence: [{ source: "authored", pageId: source.id, revision: 9 }],
        },
      ],
    });
    expect(result.created).toBe(true);
    expect(result.daily).toMatchObject({ date: DAY, status: "written", itemCount: 1 });
    expect(result.daily.proposalIds).toEqual(["digest:fact:0123456789abcdef"]);
    const page = readPageRow(db, result.daily.journalPageId!)!;
    expect(page).toMatchObject({ namespace: "journal", slug: dailySlug(DAY) });
    const row = pageRow(db, page.id);
    expect(row).toMatchObject({ kind: "journal", visibility: "owner", occurred_on: DAY });
    expect(listRecallProposals(db, { status: "pending" }, 10)[0]).toMatchObject({
      origin: "daily",
      occurredOn: DAY,
      evidence: [{ status: "current" }],
    });

    const again = daily(db);
    expect(again.created).toBe(false);
    expect(again.daily).toEqual(result.daily);
    expect(readDailyStatus(db, DAY)).toEqual(result.daily);
  });

  it("never re-proposes a statement already decided on another day", () => {
    const db = recallDb();
    const source = seedPage(db, { namespace: "team", slug: "habit" });
    const ref: RecallEvidenceRef = { source: "authored", pageId: source.id, revision: 1 };
    const suggestion = {
      id: "digest:preference:1111111111111111",
      kind: "preference" as const,
      title: "Tea",
      markdown: "Prefers tea.",
      evidence: [ref],
    };
    daily(db, { proposals: [suggestion] });
    run(db, { op: "reject", requestId: randomUUID(), id: suggestion.id });
    const next = daily(db, { day: "2026-12-21", journal: null, proposals: [suggestion] });
    expect(next.daily.proposalIds).toEqual([]);
    expect(listRecallProposals(db, {}, 10).map((p) => p.status)).toEqual(["rejected"]);
  });

  it("records an empty day without a page and skips a slug the owner already used", () => {
    const db = recallDb();
    expect(daily(db, { journal: null, itemCount: 0 }).daily).toMatchObject({
      status: "empty",
      itemCount: 0,
    });
    seedPage(db, { namespace: "journal", slug: dailySlug("2026-12-19") });
    const skipped = daily(db, { day: "2026-12-19" }).daily;
    expect(skipped.status).toBe("skipped");
    expect(skipped.journalPageId).toBeUndefined();
  });

  it("refuses a malformed day and records nothing", () => {
    const db = recallDb();
    expect(codeOf(() => daily(db, { day: "2026-02-30" }))).toBe("AUTHORED_INVALID");
    expect(readDailyStatus(db, "2026-02-30")).toBeUndefined();
  });
});

describe("recall store: exact proposal lookup", () => {
  it("finds one proposal by id or by the page it wrote, however many are newer", () => {
    const db = recallDb();
    const source = seedPage(db, { namespace: "team", slug: "standup" });
    const ref = { source: "authored" as const, pageId: source.id, revision: 1 };
    const oldest = propose(db, [ref]);
    db.prepare(
      "UPDATE authored_recall_proposals SET created_at = created_at - 60000 WHERE id = ?",
    ).run(oldest.id);
    const page = pageOf(run(db, { op: "accept", requestId: randomUUID(), id: oldest.id }));
    for (let i = 0; i < 3; i++) propose(db, [ref]);

    // The newest-first page of one would miss it; the exact filters do not.
    expect(listRecallProposals(db, { status: "accepted" }, 200)).toHaveLength(1);
    expect(listRecallProposals(db, {}, 3).map((p) => p.id)).not.toContain(oldest.id);
    for (const filter of [
      { id: oldest.id },
      { pageId: page.id },
      { id: oldest.id, pageId: page.id, status: "accepted" as const },
    ]) {
      expect(listRecallProposals(db, filter, 1)).toEqual([
        expect.objectContaining({
          id: oldest.id,
          status: "accepted",
          pageId: page.id,
          evidence: [expect.objectContaining({ ...ref, status: "current" })],
        }),
      ]);
    }
    // Every given filter must match.
    expect(listRecallProposals(db, { id: oldest.id, status: "pending" }, 1)).toEqual([]);
    expect(listRecallProposals(db, { id: oldest.id, pageId: source.id }, 1)).toEqual([]);
    expect(listRecallProposals(db, { id: "prop_missing" }, 1)).toEqual([]);
    expect(listRecallProposals(db, { pageId: "pg_missing" }, 1)).toEqual([]);
  });
});
