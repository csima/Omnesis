// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Recall's writes, run as one writer task each (`authored.recall.command`).
 *
 * Only the owner writes here. A page recall produces — an accepted proposal's
 * Memory page, a day's Journal page — is created through the authored
 * module's own `applyAuthoredCommand`, nested in this command's transaction:
 * the page, its revision, receipt and event, and recall's own row commit
 * together or not at all. Every authored request id recall uses is derived
 * from what it is for (the proposal, the day), so a retry can never write a
 * second page.
 *
 * Evidence is revalidated inside the transaction, under the write lock. A
 * proposal whose evidence changed or was withdrawn is marked `stale` and
 * cannot be accepted: recall fails closed.
 */

import { createHash, randomBytes } from "node:crypto";

import { AuthoredError } from "../domain/errors.js";
import { applyAuthoredCommand } from "../store/commands.js";
import { readPageAt, readPageRow } from "../store/repository.js";
import { revalidateEvidence, firstNotCurrent, uniqueRefs } from "./evidence.js";
import { recallEnabled } from "./flag.js";
import { OWNER_VIEWER, pageIsOwnerOnly } from "./pages.js";
import { parseDay } from "./time.js";
import {
  RECALL_LIMITS,
  RECALL_NAMESPACES,
  RECALL_PROPOSAL_KINDS,
  type RecallDailyStatus,
  type RecallEvidence,
  type RecallEvidenceRef,
  type RecallProposal,
  type RecallProposalKind,
  type RecallProposalStatus,
  type RecallSettings,
} from "./types.js";
import type { AuthoredActor, AuthoredCommand, AuthoredPage } from "../domain/types.js";
import type { Db } from "../../data/types.js";

/** The typed-page fields a recall write asks for. Ignored by a store that predates them. */
type TypedAuthoredCommand = AuthoredCommand & {
  kind?: string;
  occurredOn?: string;
  visibility?: "owner" | "shared";
  metadata?: Record<string, unknown>;
};

/** The owner deciding in the portal. */
const OWNER_ACTOR: AuthoredActor = { id: "owner", owner: true, namespaces: [], write: true };
/** The owner's opted-in daily digest. */
export const DAILY_ACTOR: AuthoredActor = {
  id: "owner:recall-daily",
  owner: true,
  namespaces: [],
  write: true,
};

export interface RecallDailyProposalInput {
  id: string;
  kind: RecallProposalKind;
  title: string;
  markdown: string;
  evidence: RecallEvidenceRef[];
}

/** What the gateway thread hands the writer. Validated at the HTTP boundary and again here. */
export type RecallWriterCommand =
  | { op: "settings"; requestId: string; daily: boolean; timeZone: string }
  | {
      op: "propose";
      requestId: string;
      kind: RecallProposalKind;
      title: string;
      markdown: string;
      evidence: RecallEvidenceRef[];
      occurredOn?: string;
    }
  | {
      op: "accept";
      requestId: string;
      id: string;
      title?: string;
      markdown?: string;
      kind?: RecallProposalKind;
    }
  | { op: "reject"; requestId: string; id: string; reason?: string }
  | {
      op: "daily";
      day: string;
      timeZone: string;
      /** Null when the day had no eligible items. */
      journal: { title: string; markdown: string } | null;
      sources: RecallEvidenceRef[];
      itemCount: number;
      proposals: RecallDailyProposalInput[];
    };

export type RecallWriterResult =
  | { settings: RecallSettings }
  | { proposal: RecallProposal; replayed: boolean }
  | { proposal: RecallProposal; page: AuthoredPage; replayed: boolean }
  | { daily: RecallDailyStatus; created: boolean };

const invalid = (detail: string) => new AuthoredError("AUTHORED_INVALID", detail);
const conflict = (detail: string) => new AuthoredError("AUTHORED_CONFLICT", detail);

/** A UUID-shaped request id derived from what the write is for, so a retry repeats it. */
export function derivedRequestId(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Refuses, rolling the whole command back, unless the page recall just wrote is owner-only. */
function requireOwnerOnly(db: Db, pageId: string): void {
  if (!pageIsOwnerOnly(db, pageId))
    throw new AuthoredError(
      "AUTHORED_FORBIDDEN",
      "the authored store did not record the page as owner-only",
    );
}

function digestOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function applyRecallCommand(
  db: Db,
  actor: AuthoredActor,
  command: RecallWriterCommand,
  now: () => number = Date.now,
  enabled: boolean = recallEnabled(),
): RecallWriterResult {
  if (!enabled) throw new AuthoredError("AUTHORED_FORBIDDEN", "authored recall is disabled");
  // Recall has no agent writes: its commands are the owner's alone.
  if (actor.owner !== true) throw new AuthoredError("AUTHORED_FORBIDDEN", "owner only");
  const at = now();
  switch (command.op) {
    case "settings":
      return db.transaction(() => writeSettings(db, command, at)).immediate();
    case "propose":
      return db.transaction(() => propose(db, actor, command, at)).immediate();
    case "accept": {
      const outcome = db.transaction(() => accept(db, actor, command, at)).immediate();
      // The stale mark committed; the accept itself is refused.
      if ("stale" in outcome) throw conflict(outcome.stale);
      return outcome;
    }
    case "reject":
      return db.transaction(() => reject(db, actor, command, at)).immediate();
    case "daily":
      return db.transaction(() => daily(db, command, at)).immediate();
  }
}

// ── settings ─────────────────────────────────────────────────────────

interface SettingsRow {
  daily: number;
  time_zone: string;
  updated_at: number;
}

export function readRecallSettings(db: Db, fallbackTimeZone: string): RecallSettings {
  const row = db
    .prepare<[], SettingsRow>(
      "SELECT daily, time_zone, updated_at FROM authored_recall_settings WHERE id = 1",
    )
    .get();
  if (!row) return { daily: false, timeZone: fallbackTimeZone };
  return { daily: row.daily === 1, timeZone: row.time_zone, updatedAt: row.updated_at };
}

function writeSettings(
  db: Db,
  command: Extract<RecallWriterCommand, { op: "settings" }>,
  at: number,
): RecallWriterResult {
  if (typeof command.daily !== "boolean") throw invalid("daily must be a boolean");
  if (
    typeof command.timeZone !== "string" ||
    command.timeZone.length < 1 ||
    command.timeZone.length > 64
  )
    throw invalid("timeZone is required");
  db.prepare(
    `INSERT INTO authored_recall_settings (id, daily, time_zone, updated_at) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET daily = excluded.daily, time_zone = excluded.time_zone, updated_at = excluded.updated_at`,
  ).run(command.daily ? 1 : 0, command.timeZone, at);
  return { settings: { daily: command.daily, timeZone: command.timeZone, updatedAt: at } };
}

// ── proposals ────────────────────────────────────────────────────────

interface ProposalRow {
  id: string;
  status: RecallProposalStatus;
  origin: "owner" | "daily";
  kind: string;
  title: string;
  markdown: string;
  occurred_on: string | null;
  evidence: string;
  actor_id: string;
  request_id: string;
  input_digest: string;
  created_at: number;
  decided_at: number | null;
  page_id: string | null;
  page_revision: number | null;
  stale_reason: string | null;
  reject_reason: string | null;
}

const PROPOSAL_COLUMNS =
  "id, status, origin, kind, title, markdown, occurred_on, evidence, actor_id, request_id, input_digest, created_at, decided_at, page_id, page_revision, stale_reason, reject_reason";

function readProposalRow(db: Db, id: string): ProposalRow | undefined {
  return db
    .prepare<[string], ProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM authored_recall_proposals WHERE id = ?`,
    )
    .get(id);
}

function storedRefs(row: ProposalRow): RecallEvidenceRef[] {
  try {
    const parsed: unknown = JSON.parse(row.evidence);
    return Array.isArray(parsed) ? uniqueRefs(parsed.filter(isRef)) : [];
  } catch {
    return [];
  }
}

export function isRef(value: unknown): value is RecallEvidenceRef {
  if (typeof value !== "object" || value === null) return false;
  const ref = value as Record<string, unknown>;
  if (ref.source === "authored")
    return (
      typeof ref.pageId === "string" &&
      ref.pageId.length >= 1 &&
      ref.pageId.length <= 100 &&
      typeof ref.revision === "number" &&
      Number.isSafeInteger(ref.revision) &&
      ref.revision >= 1
    );
  if (ref.source === "document")
    return (
      typeof ref.documentId === "string" &&
      ref.documentId.length >= 1 &&
      ref.documentId.length <= 200 &&
      typeof ref.contentHash === "string" &&
      ref.contentHash.length >= 1 &&
      ref.contentHash.length <= 200
    );
  return false;
}

/** A stored proposal with its evidence as it stands now. */
export function toProposal(db: Db, row: ProposalRow, evidence?: RecallEvidence[]): RecallProposal {
  const proposal: RecallProposal = {
    id: row.id,
    status: row.status,
    origin: row.origin,
    kind: row.kind as RecallProposalKind,
    title: row.title,
    markdown: row.markdown,
    evidence: evidence ?? revalidateEvidence(db, storedRefs(row), OWNER_VIEWER),
    createdAt: row.created_at,
  };
  if (row.occurred_on !== null) proposal.occurredOn = row.occurred_on;
  if (row.decided_at !== null) proposal.decidedAt = row.decided_at;
  if (row.page_id !== null) proposal.pageId = row.page_id;
  if (row.page_revision !== null) proposal.pageRevision = row.page_revision;
  if (row.stale_reason !== null) proposal.staleReason = row.stale_reason;
  if (row.reject_reason !== null) proposal.rejectReason = row.reject_reason;
  return proposal;
}

/** Narrows a proposals read to one proposal or to the one that wrote a page. */
export interface RecallProposalFilter {
  status?: RecallProposalStatus | undefined;
  id?: string | undefined;
  pageId?: string | undefined;
}

/**
 * The owner's proposals, newest first. Evidence is revalidated on every read,
 * so a pending proposal whose source changed shows it before anyone tries to
 * accept it. A proposal the owner has not accepted that cites a withdrawn
 * source is left out: its text restates that source, and a withdrawn source
 * is never shown again. (An accepted one is the owner's own Memory page now.)
 * `id` and `pageId` look a proposal up exactly, however old it is; every
 * given filter must match.
 */
export function listRecallProposals(
  db: Db,
  filter: RecallProposalFilter,
  limit: number,
): RecallProposal[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.status !== undefined) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.id !== undefined) {
    clauses.push("id = ?");
    params.push(filter.id);
  }
  if (filter.pageId !== undefined) {
    clauses.push("page_id = ?");
    params.push(filter.pageId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")} ` : "";
  const rows = db
    .prepare<(string | number)[], ProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM authored_recall_proposals ${where}ORDER BY created_at DESC, id LIMIT ?`,
    )
    .all(...params, limit);
  return rows
    .map((row) => toProposal(db, row))
    .filter(
      (proposal) =>
        proposal.status === "accepted" ||
        proposal.evidence.every((item) => item.status !== "withdrawn"),
    );
}

function validKind(kind: unknown): kind is RecallProposalKind {
  return typeof kind === "string" && (RECALL_PROPOSAL_KINDS as readonly string[]).includes(kind);
}

function validTitle(title: unknown): title is string {
  return typeof title === "string" && title.length >= 1 && title.length <= 200;
}

function validMarkdown(markdown: unknown): markdown is string {
  return typeof markdown === "string" && markdown.length >= 1 && markdown.length <= 65536;
}

function checkedRefs(refs: unknown): RecallEvidenceRef[] {
  if (!Array.isArray(refs) || refs.length < 1 || refs.length > RECALL_LIMITS.evidenceMax)
    throw invalid(`evidence must cite 1-${RECALL_LIMITS.evidenceMax} refs`);
  if (!refs.every(isRef)) throw invalid("evidence ref is malformed");
  return uniqueRefs(refs);
}

function propose(
  db: Db,
  actor: AuthoredActor,
  command: Extract<RecallWriterCommand, { op: "propose" }>,
  at: number,
): RecallWriterResult {
  if (!validKind(command.kind)) throw invalid("unknown kind");
  if (!validTitle(command.title)) throw invalid("title must be 1-200 characters");
  if (!validMarkdown(command.markdown)) throw invalid("markdown must be 1-65536 characters");
  if (command.occurredOn !== undefined && !parseDay(command.occurredOn))
    throw invalid("occurredOn must be YYYY-MM-DD");
  const refs = checkedRefs(command.evidence);
  const input = digestOf([
    command.kind,
    command.title,
    command.markdown,
    refs,
    command.occurredOn ?? null,
  ]);

  const prior = db
    .prepare<[string, string], ProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM authored_recall_proposals WHERE actor_id = ? AND request_id = ?`,
    )
    .get(actor.id, command.requestId);
  if (prior) {
    if (prior.input_digest !== input)
      throw conflict("requestId was already used with different input");
    return { proposal: toProposal(db, prior), replayed: true };
  }

  // Only current, citable evidence: no changed or withdrawn source, and none of recall's own pages.
  const evidence = revalidateEvidence(db, refs, OWNER_VIEWER);
  if (firstNotCurrent(evidence)) throw invalid("evidence is not current or may not be cited");

  const id = `prop_${randomBytes(12).toString("hex")}`;
  db.prepare(
    `INSERT INTO authored_recall_proposals
       (id, status, origin, kind, title, markdown, occurred_on, evidence, actor_id, request_id, input_digest, created_at)
     VALUES (?, 'pending', 'owner', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    command.kind,
    command.title,
    command.markdown,
    command.occurredOn ?? null,
    JSON.stringify(refs),
    actor.id,
    command.requestId,
    input,
    at,
  );
  return { proposal: toProposal(db, readProposalRow(db, id)!, evidence), replayed: false };
}

function acceptedPage(db: Db, row: ProposalRow): AuthoredPage {
  const head = readPageRow(db, row.page_id!);
  const page = head && readPageAt(db, head, row.page_revision!);
  if (!page) throw new AuthoredError("AUTHORED_NOT_FOUND", "the accepted page is missing");
  return page;
}

/** A short, stable slug for an accepted proposal's page. */
export function proposalSlug(kind: string, id: string): string {
  return `${kind}-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
}

function accept(
  db: Db,
  actor: AuthoredActor,
  command: Extract<RecallWriterCommand, { op: "accept" }>,
  at: number,
): RecallWriterResult | { stale: string } {
  if (command.kind !== undefined && !validKind(command.kind)) throw invalid("unknown kind");
  if (command.title !== undefined && !validTitle(command.title))
    throw invalid("title must be 1-200 characters");
  if (command.markdown !== undefined && !validMarkdown(command.markdown))
    throw invalid("markdown must be 1-65536 characters");
  const row = readProposalRow(db, command.id);
  if (!row) throw new AuthoredError("AUTHORED_NOT_FOUND", "proposal not found");
  if (row.status === "accepted") {
    const proposal = toProposal(db, row);
    return { proposal, page: acceptedPage(db, row), replayed: true };
  }
  if (row.status === "rejected") throw conflict("the proposal was rejected");
  if (row.status === "stale") throw conflict("the proposal's evidence changed or was withdrawn");

  const refs = storedRefs(row);
  const evidence = revalidateEvidence(db, refs, OWNER_VIEWER);
  const failing = refs.length === 0 ? undefined : firstNotCurrent(evidence);
  if (refs.length === 0 || failing) {
    const reason =
      refs.length === 0
        ? "the proposal cites no evidence"
        : failing!.status === "changed"
          ? "a cited source changed since it was proposed"
          : "a cited source was withdrawn";
    db.prepare(
      "UPDATE authored_recall_proposals SET status = 'stale', stale_reason = ? WHERE id = ? AND status = 'pending'",
    ).run(reason, row.id);
    return { stale: `the proposal's evidence is no longer current: ${reason}` };
  }

  const kind = command.kind ?? (row.kind as RecallProposalKind);
  const title = command.title ?? row.title;
  const markdown = command.markdown ?? row.markdown;
  const create: TypedAuthoredCommand = {
    op: "create",
    requestId: derivedRequestId(`authored-recall:accept:${row.id}`),
    namespace: RECALL_NAMESPACES.memory,
    slug: proposalSlug(kind, row.id),
    title,
    markdown,
    reason: `Accepted recall proposal ${row.id}`,
    kind,
    visibility: "owner",
    // The proposal row keeps the evidence; the page points back to it and
    // stays well inside the store's metadata bound.
    metadata: { origin: "recall-proposal", proposalId: row.id, evidenceCount: refs.length },
  };
  // The authored writer's own command, nested: its page, revision, receipt and
  // event commit with this proposal's decision or not at all.
  const written = applyAuthoredCommand(db, OWNER_ACTOR, create, true, () => at);
  requireOwnerOnly(db, written.page.id);
  db.prepare(
    `UPDATE authored_recall_proposals
        SET status = 'accepted', kind = ?, title = ?, markdown = ?, decided_at = ?, decided_by = ?,
            page_id = ?, page_revision = ?
      WHERE id = ?`,
  ).run(kind, title, markdown, at, actor.id, written.page.id, written.page.revision, row.id);
  const proposal = toProposal(db, readProposalRow(db, row.id)!, evidence);
  return { proposal, page: written.page, replayed: written.replayed };
}

function reject(
  db: Db,
  actor: AuthoredActor,
  command: Extract<RecallWriterCommand, { op: "reject" }>,
  at: number,
): RecallWriterResult {
  if (
    command.reason !== undefined &&
    (typeof command.reason !== "string" || command.reason.length > 500)
  )
    throw invalid("reason must be at most 500 characters");
  const row = readProposalRow(db, command.id);
  if (!row) throw new AuthoredError("AUTHORED_NOT_FOUND", "proposal not found");
  if (row.status === "rejected") return { proposal: toProposal(db, row), replayed: true };
  if (row.status === "accepted")
    throw conflict("the proposal was accepted; archive its page to forget it");
  db.prepare(
    "UPDATE authored_recall_proposals SET status = 'rejected', decided_at = ?, decided_by = ?, reject_reason = ? WHERE id = ?",
  ).run(at, actor.id, command.reason ?? null, row.id);
  return { proposal: toProposal(db, readProposalRow(db, row.id)!), replayed: false };
}

// ── daily digest ledger ──────────────────────────────────────────────

interface DigestRow {
  day: string;
  status: "written" | "empty" | "skipped";
  journal_page_id: string | null;
  item_count: number;
  proposal_ids: string;
  created_at: number;
}

export function readDailyStatus(db: Db, day: string): RecallDailyStatus | undefined {
  const row = db
    .prepare<[string], DigestRow>(
      "SELECT day, status, journal_page_id, item_count, proposal_ids, created_at FROM authored_recall_digests WHERE day = ?",
    )
    .get(day);
  if (!row) return undefined;
  const status: RecallDailyStatus = {
    date: row.day,
    status: row.status,
    proposalIds: JSON.parse(row.proposal_ids) as string[],
    itemCount: row.item_count,
    generatedAt: row.created_at,
  };
  if (row.journal_page_id !== null) status.journalPageId = row.journal_page_id;
  return status;
}

/** The slug of a day's journal page. */
export function dailySlug(day: string): string {
  return `daily-${day}`;
}

function daily(
  db: Db,
  command: Extract<RecallWriterCommand, { op: "daily" }>,
  at: number,
): RecallWriterResult {
  if (!parseDay(command.day)) throw invalid("day must be YYYY-MM-DD");
  const existing = readDailyStatus(db, command.day);
  // One digest per day, whoever asked first.
  if (existing) return { daily: existing, created: false };
  if (!Number.isSafeInteger(command.itemCount) || command.itemCount < 0)
    throw invalid("itemCount is malformed");
  const sources = Array.isArray(command.sources) ? uniqueRefs(command.sources.filter(isRef)) : [];

  let status: "written" | "empty" | "skipped" = "empty";
  let journalPageId: string | null = null;
  if (command.journal) {
    if (!validTitle(command.journal.title) || !validMarkdown(command.journal.markdown))
      throw invalid("journal page is malformed");
    const create: TypedAuthoredCommand = {
      op: "create",
      requestId: derivedRequestId(`authored-recall:daily:${command.day}`),
      namespace: RECALL_NAMESPACES.journal,
      slug: dailySlug(command.day),
      title: command.journal.title,
      markdown: command.journal.markdown,
      reason: `Daily summary for ${command.day}`,
      kind: "journal",
      occurredOn: command.day,
      visibility: "owner",
      metadata: {
        origin: "recall-daily",
        date: command.day,
        timeZone: command.timeZone,
        itemCount: command.itemCount,
      },
    };
    try {
      journalPageId = applyAuthoredCommand(db, DAILY_ACTOR, create, true, () => at).page.id;
      requireOwnerOnly(db, journalPageId);
      status = "written";
    } catch (error) {
      // The owner already wrote a page under that slug: keep theirs, write none.
      if (!(error instanceof AuthoredError) || error.code !== "AUTHORED_CONFLICT") throw error;
      status = "skipped";
    }
  }

  const proposalIds: string[] = [];
  const insert = db.prepare(
    `INSERT OR IGNORE INTO authored_recall_proposals
       (id, status, origin, kind, title, markdown, occurred_on, evidence, actor_id, request_id, input_digest, created_at)
     VALUES (?, 'pending', 'daily', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const input of (command.proposals ?? []).slice(0, RECALL_LIMITS.dayProposalsMax)) {
    if (
      typeof input.id !== "string" ||
      input.id.length < 1 ||
      input.id.length > 128 ||
      !validKind(input.kind) ||
      !validTitle(input.title) ||
      !validMarkdown(input.markdown) ||
      !Array.isArray(input.evidence)
    )
      continue;
    const refs = uniqueRefs(input.evidence.filter(isRef)).slice(0, RECALL_LIMITS.evidenceMax);
    // A suggestion without current, citable evidence is not proposed at all.
    if (refs.length === 0 || firstNotCurrent(revalidateEvidence(db, refs, OWNER_VIEWER))) continue;
    const changes = insert.run(
      input.id,
      input.kind,
      input.title,
      input.markdown,
      command.day,
      JSON.stringify(refs),
      DAILY_ACTOR.id,
      input.id,
      digestOf([input.kind, input.title, input.markdown, refs]),
      at,
    ).changes;
    if (changes > 0) proposalIds.push(input.id);
  }

  db.prepare(
    `INSERT INTO authored_recall_digests (day, time_zone, status, journal_page_id, item_count, sources, proposal_ids, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    command.day,
    command.timeZone,
    status,
    journalPageId,
    command.itemCount,
    JSON.stringify(sources),
    JSON.stringify(proposalIds),
    at,
  );
  return { daily: readDailyStatus(db, command.day)!, created: true };
}
