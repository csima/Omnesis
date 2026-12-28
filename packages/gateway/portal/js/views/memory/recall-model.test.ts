// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The recall panels' pure rules: what the capability description turns on,
 * what a search sends, where a result opens, when a suggestion may be
 * accepted, which day the recap follows, and that only the newest of
 * several requests reaches the screen. All data is fictional.
 */

import { describe, expect, test } from "vitest";

import {
  acceptCommand,
  acceptedEvidence,
  bareRef,
  canAccept,
  canReject,
  createLatest,
  dayIn,
  draftFromHit,
  evidenceSummary,
  groupProposals,
  isCitable,
  isDay,
  isEvidence,
  isProposal,
  isRecallHit,
  openTarget,
  proposalDraftProblems,
  proposeCommand,
  recallFeatures,
  recapOf,
  recapWindow,
  recordProvenance,
  refKey,
  searchRequest,
  // @ts-expect-error — portal modules are plain JS without sibling declarations.
} from "./recall-model.js";

const CAPABILITIES = {
  version: 1,
  query: ["capabilities", "search", "evidence", "proposals", "daily", "settings"],
  command: ["settings", "propose", "accept", "reject", "digest"],
  scopes: ["memory", "journal", "sources"],
  sourcesAvailable: true,
  kinds: ["fact", "preference", "note", "person", "company", "commitment"],
  limits: { text: 200, results: 50, evidence: 20 },
};

const AUTHORED_REF = { source: "authored", pageId: "pg_fictional_1", revision: 3 };
const DOCUMENT_REF = { source: "document", documentId: "doc-fictional-9", contentHash: "sha256:abc" };

const proposal = (over: Record<string, unknown> = {}) => ({
  id: "prop_000000000000000000000001",
  status: "pending",
  origin: "owner",
  kind: "fact",
  title: "Maya Reeves prefers morning calls",
  markdown: "Maya Reeves prefers calls before 10:00.",
  evidence: [{ ...AUTHORED_REF, status: "current", title: "Call notes" }],
  createdAt: 1_767_000_000_000,
  ...over,
});

describe("recallFeatures", () => {
  test("turns on only what the gateway advertises", () => {
    const features = recallFeatures(CAPABILITIES);
    expect(features).toMatchObject({
      search: true,
      scopes: ["memory", "journal", "sources"],
      evidence: true,
      proposals: true,
      propose: true,
      daily: true,
      digest: true,
    });
    expect(Object.isFrozen(features)).toBe(true);
  });

  test("null, malformed or empty capabilities turn everything off", () => {
    expect(recallFeatures(null)).toBeNull();
    expect(recallFeatures({ query: [], command: [] })).toBeNull();
    expect(recallFeatures({ version: 1, query: [], command: [] })).toMatchObject({
      search: false,
      proposals: false,
      propose: false,
      daily: false,
      digest: false,
    });
  });

  test("leaves sources out unless the gateway says they can be searched", () => {
    expect(recallFeatures({ ...CAPABILITIES, sourcesAvailable: false }).scopes).toEqual(["memory", "journal"]);
    const { sourcesAvailable: _ignored, ...withoutFlag } = CAPABILITIES;
    expect(recallFeatures(withoutFlag).scopes).toEqual(["memory", "journal"]);
  });

  test("reviewing needs both accept and reject; proposing needs evidence", () => {
    expect(recallFeatures({ ...CAPABILITIES, command: ["accept"] }).proposals).toBe(false);
    expect(recallFeatures({ ...CAPABILITIES, query: ["search", "proposals"] }).propose).toBe(false);
  });

  test("keeps limits within the published bounds and kinds within the known ones", () => {
    const features = recallFeatures({ ...CAPABILITIES, limits: { text: 9999, results: 5, evidence: -1 }, kinds: ["fact", "spell"] });
    expect(features.limits).toEqual({ text: 200, results: 5, evidence: 20 });
    expect(features.kinds).toEqual(["fact"]);
  });
});

describe("searchRequest", () => {
  const features = recallFeatures(CAPABILITIES);

  test("is null for blank text or no scope", () => {
    expect(searchRequest({ text: "   ", scopes: ["memory"] }, features)).toBeNull();
    expect(searchRequest({ text: "maya", scopes: ["elsewhere"] }, features)).toBeNull();
    expect(searchRequest({ text: "maya", scopes: [] }, null)).toBeNull();
  });

  test("trims text, sends scopes only when narrowed, and asks for a page of results", () => {
    expect(searchRequest({ text: "  maya  ", scopes: ["memory", "journal", "sources"] }, features)).toEqual({ text: "maya", limit: 20 });
    expect(searchRequest({ text: "maya", scopes: ["journal"] }, features)).toEqual({ text: "maya", scopes: ["journal"], limit: 20 });
  });

  test("cuts text at the bound by characters, never inside one", () => {
    const narrow = recallFeatures({ ...CAPABILITIES, limits: { text: 3 } });
    expect(searchRequest({ text: "😀😀😀😀", scopes: [] }, narrow)!.text).toBe("😀😀😀");
  });
});

describe("shapes", () => {
  test("accepts a published hit and rejects one that is half understood", () => {
    const hit = { ref: AUTHORED_REF, scope: "memory", title: "T", snippet: "S", score: 1, updatedAt: 1, citable: true };
    expect(isRecallHit(hit)).toBe(true);
    expect(isRecallHit({ ...hit, scope: "web" })).toBe(false);
    expect(isRecallHit({ ...hit, occurredOn: "2026-02-30" })).toBe(false);
    expect(isRecallHit({ ...hit, ref: { source: "authored", pageId: "x", revision: 0 } })).toBe(false);
    expect(isRecallHit({ ...hit, citable: "yes" })).toBe(false);
  });

  test("evidence must carry a known status", () => {
    expect(isEvidence({ ...DOCUMENT_REF, status: "current" })).toBe(true);
    expect(isEvidence({ ...DOCUMENT_REF, status: "unknown" })).toBe(false);
  });

  test("a proposal with malformed evidence is not a proposal", () => {
    expect(isProposal(proposal())).toBe(true);
    expect(isProposal(proposal({ evidence: [{ ...AUTHORED_REF }] }))).toBe(false);
    expect(isProposal(proposal({ origin: "agent" }))).toBe(false);
  });

  test("isDay checks the calendar", () => {
    expect(isDay("2026-02-28")).toBe(true);
    expect(isDay("2026-02-29")).toBe(false);
    expect(isDay("2028-02-29")).toBe(true);
    expect(isDay("2026-2-1")).toBe(false);
  });
});

describe("refs and targets", () => {
  test("refKey and bareRef identify a version and drop everything else", () => {
    expect(refKey(AUTHORED_REF)).toBe("a:pg_fictional_1@3");
    expect(refKey(DOCUMENT_REF)).toBe("d:doc-fictional-9#sha256:abc");
    expect(refKey({ source: "web" })).toBe("");
    expect(bareRef({ ...AUTHORED_REF, status: "current", title: "x" })).toEqual(AUTHORED_REF);
  });

  test("journal entries open on their day, records in Memory, documents in the document view", () => {
    expect(openTarget({ ref: AUTHORED_REF, occurredOn: "2026-03-09" }, "journal")).toEqual({ kind: "journal", href: "/portal/journal/2026-03-09" });
    expect(openTarget({ ref: AUTHORED_REF }, "memory")).toEqual({ kind: "memory", id: "pg_fictional_1", href: "/portal/memory/pg_fictional_1" });
    expect(openTarget({ ref: { ...DOCUMENT_REF, documentId: "a/b" } }, "sources")).toEqual({ kind: "document", href: "/portal/doc/a%2Fb" });
    expect(openTarget({ ref: { source: "web" } }, "memory")).toBeNull();
  });

  test("a hit is citable unless the gateway says it is not", () => {
    expect(isCitable({})).toBe(true);
    expect(isCitable({ citable: false })).toBe(false);
    // Without the flag, a daily recap page is still recognised.
    expect(isCitable({ namespace: "journal", slug: "daily-2026-03-09" })).toBe(false);
    expect(isCitable({ namespace: "journal", slug: "daily-2026-03-09", citable: true })).toBe(true);
    expect(isCitable({ namespace: "journal", slug: "2026-03-09-a1b2" })).toBe(true);
  });
});

describe("suggestions", () => {
  test("only a pending suggestion whose evidence is all current may be accepted", () => {
    expect(canAccept(proposal())).toBe(true);
    expect(canAccept(proposal({ evidence: [] }))).toBe(false);
    expect(canAccept(proposal({ evidence: [{ ...AUTHORED_REF, status: "changed" }] }))).toBe(false);
    expect(canAccept(proposal({ status: "stale" }))).toBe(false);
    expect(canReject(proposal({ status: "stale" }))).toBe(true);
    expect(canReject(proposal({ status: "accepted" }))).toBe(false);
  });

  test("evidenceSummary counts by status", () => {
    expect(evidenceSummary([{ status: "current" }, { status: "withdrawn" }])).toEqual({
      current: 1,
      changed: 0,
      withdrawn: 1,
      total: 2,
      allCurrent: false,
    });
  });

  test("groups review before decided, acceptable first", () => {
    const blocked = proposal({ id: "b", createdAt: 3, evidence: [{ ...AUTHORED_REF, status: "changed" }] });
    const ok = proposal({ id: "a", createdAt: 1 });
    const stale = proposal({ id: "c", status: "stale", createdAt: 2 });
    const done = proposal({ id: "d", status: "accepted", decidedAt: 5 });
    const { review, decided } = groupProposals([blocked, stale, done, ok]);
    expect(review.map((p: { id: string }) => p.id)).toEqual(["a", "b", "c"]);
    expect(decided.map((p: { id: string }) => p.id)).toEqual(["d"]);
  });

  test("the accept command carries only what the owner changed", () => {
    const p = proposal();
    expect(acceptCommand(p, { title: p.title, markdown: p.markdown, kind: "fact" })).toEqual({ id: p.id });
    expect(acceptCommand(p, { title: " Maya Reeves calls early ", markdown: p.markdown, kind: "preference" })).toEqual({
      id: p.id,
      title: "Maya Reeves calls early",
      kind: "preference",
    });
    expect(acceptCommand(p, { kind: "decision" })).toEqual({ id: p.id });
  });

  test("draft problems are message keys", () => {
    expect(proposalDraftProblems({ title: "", markdown: "", kind: "fact" })).toEqual({ title: "recall.validation.required" });
    expect(proposalDraftProblems({ title: "x".repeat(201), markdown: "", kind: "fact" }, { requireMarkdown: true })).toEqual({
      title: "recall.validation.tooLong",
      markdown: "recall.validation.required",
    });
    expect(proposalDraftProblems({ title: "x", markdown: "y", kind: "journal" })).toEqual({ kind: "recall.validation.required" });
  });

  test("a suggestion from a result cites exactly that version", () => {
    const hit = { ref: { ...AUTHORED_REF }, scope: "memory", title: "Call notes", snippet: "Prefers mornings", score: 1, updatedAt: 1 };
    const draft = draftFromHit(hit);
    expect(draft).toEqual({ kind: "fact", title: "Call notes", markdown: "Prefers mornings" });
    expect(proposeCommand(draft, hit)).toEqual({ kind: "fact", title: "Call notes", markdown: "Prefers mornings", evidence: [AUTHORED_REF] });
  });

  test("provenance and recaps are read only from recall's own metadata", () => {
    expect(recordProvenance({ metadata: { origin: "recall-proposal", proposalId: "p", evidence: [{ ...AUTHORED_REF, status: "x" }, { bad: 1 }] } })).toEqual({
      proposalId: "p",
      evidence: [AUTHORED_REF],
      evidenceCount: 1,
    });
    // The gateway's shape: the page names its proposal and how much evidence it had.
    expect(recordProvenance({ metadata: { origin: "recall-proposal", proposalId: "p", evidenceCount: 2 } })).toEqual({
      proposalId: "p",
      evidence: [],
      evidenceCount: 2,
    });
    expect(recordProvenance({ metadata: { origin: "owner" } })).toBeNull();
    expect(recordProvenance({})).toBeNull();
    expect(recapOf({ metadata: { origin: "recall-daily", date: "2026-03-09", itemCount: 4 } })).toEqual({ date: "2026-03-09", itemCount: 4 });
  });

  test("an accepted memory's refs come from the accepted proposal that wrote it", () => {
    const accepted = { id: "p1", status: "accepted", pageId: "pg_kept", evidence: [{ ...AUTHORED_REF, status: "current" }, { bad: 1 }] };
    const pending = { id: "p2", status: "pending", pageId: "pg_other", evidence: [{ ...AUTHORED_REF, status: "current" }] };
    expect(acceptedEvidence([pending, accepted], "p1", "pg_x")).toEqual([AUTHORED_REF]);
    expect(acceptedEvidence([accepted], null, "pg_kept")).toEqual([AUTHORED_REF]);
    expect(acceptedEvidence([pending], "p2", "pg_other")).toEqual([]);
    expect(acceptedEvidence(undefined, "p1", "pg_kept")).toEqual([]);
  });
});

describe("days", () => {
  test("dayIn reads the day in the recap's zone, with Latin digits", () => {
    const instant = new Date("2026-03-10T02:30:00Z");
    expect(dayIn("UTC", instant)).toBe("2026-03-10");
    expect(dayIn("America/Los_Angeles", instant)).toBe("2026-03-09");
    expect(dayIn("Asia/Tokyo", instant)).toBe("2026-03-10");
    expect(dayIn("Not/AZone", instant)).toBeNull();
  });

  test("recapWindow: today is not finished, the last 31 days are, older ones are out of reach", () => {
    expect(recapWindow("2026-03-10", "2026-03-10")).toBe("future");
    expect(recapWindow("2026-03-11", "2026-03-10")).toBe("future");
    expect(recapWindow("2026-03-09", "2026-03-10")).toBe("recent");
    expect(recapWindow("2026-02-07", "2026-03-10")).toBe("recent");
    expect(recapWindow("2026-02-06", "2026-03-10")).toBe("old");
    expect(recapWindow("2026-03-09", null)).toBe("old");
  });
});

describe("createLatest", () => {
  test("only the newest ticket is current, and the older one is aborted", () => {
    const latest = createLatest();
    const first = latest.begin();
    const second = latest.begin();
    expect(first.current()).toBe(false);
    expect(first.signal.aborted).toBe(true);
    expect(second.current()).toBe(true);
    latest.cancel();
    expect(second.current()).toBe(false);
    expect(second.signal.aborted).toBe(true);
  });
});
