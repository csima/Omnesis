// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

// Pure rules for the recall panels on Memory and Journal: the shapes the
// gateway promises, which scopes a search may use, where a result opens,
// whether a suggestion can be accepted as it stands, which calendar day the
// recap follows, and a guard that lets only the newest of several requests
// reach the screen. The gateway still decides everything; nothing here
// widens what it allows.

const RECALL_SCOPES = Object.freeze(["memory", "journal", "sources"]);
/** Kinds a suggestion may become; decisions and journal entries are written by people. */
const PROPOSAL_KINDS = Object.freeze(["fact", "preference", "note", "person", "company", "commitment"]);
const PROPOSAL_STATUSES = Object.freeze(["pending", "accepted", "rejected", "stale"]);
const EVIDENCE_STATUSES = Object.freeze(["current", "changed", "withdrawn"]);
const DAILY_STATES = Object.freeze(["written", "empty", "skipped", "missing", "disabled"]);

/** Fallback bounds, used when the capability description leaves one out. */
const RECALL_DEFAULT_LIMITS = Object.freeze({ text: 200, results: 50, evidence: 20 });
export const PROPOSAL_TITLE_MAX = 200;
export const PROPOSAL_MARKDOWN_MAX = 65_536;
export const REJECT_REASON_MAX = 500;
/** How many days back the owner may ask for a recap. */
const DIGEST_DAYS_BACK = 31;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string";
const isNonEmpty = (value) => typeof value === "string" && value !== "";
const isTime = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const optional = (value, check) => value === undefined || check(value);

/** Whether a value is a real calendar day written YYYY-MM-DD. */
export function isDay(value) {
  if (typeof value !== "string") return false;
  const match = DAY_RE.exec(value);
  if (!match) return false;
  const [, y, m, d] = match.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

// ── shapes ──────────────────────────────────────────────────────────

export function isEvidenceRef(ref) {
  if (!isObject(ref)) return false;
  if (ref.source === "authored") return isNonEmpty(ref.pageId) && Number.isInteger(ref.revision) && ref.revision > 0;
  if (ref.source === "document") return isNonEmpty(ref.documentId) && isNonEmpty(ref.contentHash);
  return false;
}

export function isEvidence(item) {
  return isEvidenceRef(item) && EVIDENCE_STATUSES.includes(item.status)
    && optional(item.title, isText) && optional(item.namespace, isText) && optional(item.sourceId, isText);
}

export function isRecallHit(hit) {
  return isObject(hit) && isEvidenceRef(hit.ref) && RECALL_SCOPES.includes(hit.scope)
    && isText(hit.title) && isText(hit.snippet) && typeof hit.score === "number" && isTime(hit.updatedAt)
    && optional(hit.citable, (value) => typeof value === "boolean")
    && optional(hit.kind, isText) && optional(hit.occurredOn, isDay) && optional(hit.sourceId, isText)
    && optional(hit.namespace, isText) && optional(hit.slug, isText);
}

export function isProposal(proposal) {
  return isObject(proposal) && isNonEmpty(proposal.id) && PROPOSAL_STATUSES.includes(proposal.status)
    && (proposal.origin === "owner" || proposal.origin === "daily")
    && isNonEmpty(proposal.kind) && isText(proposal.title) && isText(proposal.markdown)
    && Array.isArray(proposal.evidence) && proposal.evidence.every(isEvidence) && isTime(proposal.createdAt)
    && optional(proposal.occurredOn, isDay) && optional(proposal.pageId, isText)
    && optional(proposal.staleReason, isText) && optional(proposal.rejectReason, isText);
}

export function isDailyStatus(daily) {
  return isObject(daily) && isDay(daily.date) && DAILY_STATES.includes(daily.status)
    && Array.isArray(daily.proposalIds) && daily.proposalIds.every(isText)
    && Number.isInteger(daily.itemCount) && daily.itemCount >= 0
    && optional(daily.journalPageId, isText) && optional(daily.generatedAt, isTime);
}

export function isRecallSettings(settings) {
  return isObject(settings) && typeof settings.daily === "boolean" && isNonEmpty(settings.timeZone);
}

export function isRecallCapabilities(capabilities) {
  return isObject(capabilities) && Number.isInteger(capabilities.version)
    && Array.isArray(capabilities.query) && Array.isArray(capabilities.command);
}

/**
 * What the panels may offer, read only from the capability description.
 * Anything not advertised stays off, and null capabilities give null.
 */
export function recallFeatures(capabilities) {
  if (!isRecallCapabilities(capabilities)) return null;
  const query = new Set(capabilities.query);
  const command = new Set(capabilities.command);
  const advertisedScopes = Array.isArray(capabilities.scopes) ? capabilities.scopes : RECALL_SCOPES;
  const scopes = RECALL_SCOPES.filter((scope) => advertisedScopes.includes(scope)
    && (scope !== "sources" || capabilities.sourcesAvailable === true));
  const limits = isObject(capabilities.limits) ? capabilities.limits : {};
  const bound = (name) => (Number.isInteger(limits[name]) && limits[name] > 0
    ? Math.min(limits[name], RECALL_DEFAULT_LIMITS[name])
    : RECALL_DEFAULT_LIMITS[name]);
  const kinds = Array.isArray(capabilities.kinds) ? PROPOSAL_KINDS.filter((kind) => capabilities.kinds.includes(kind)) : [...PROPOSAL_KINDS];
  return Object.freeze({
    search: query.has("search") && scopes.length > 0,
    scopes: Object.freeze(scopes),
    evidence: query.has("evidence"),
    proposals: query.has("proposals") && command.has("accept") && command.has("reject"),
    propose: command.has("propose") && query.has("evidence"),
    daily: query.has("daily") && query.has("settings") && command.has("settings"),
    digest: command.has("digest"),
    kinds: Object.freeze(kinds),
    limits: Object.freeze({ text: bound("text"), results: bound("results"), evidence: bound("evidence") }),
  });
}

// ── search ──────────────────────────────────────────────────────────

/**
 * The request for a search, or null when there is nothing to send: blank
 * text or no scope left. Text is trimmed and cut at the advertised bound
 * (by characters, not code units), and only offered scopes are sent.
 */
export function searchRequest({ text, scopes }, features) {
  if (!features?.search) return null;
  const chars = [...String(text ?? "").trim()];
  if (!chars.length) return null;
  const wanted = (scopes?.length ? scopes : features.scopes).filter((scope) => features.scopes.includes(scope));
  if (!wanted.length) return null;
  return {
    text: chars.slice(0, features.limits.text).join(""),
    ...(wanted.length === features.scopes.length ? {} : { scopes: wanted }),
    limit: Math.min(20, features.limits.results),
  };
}

/** A stable identity for a hit or evidence item. */
export function refKey(ref) {
  if (!isEvidenceRef(ref)) return "";
  return ref.source === "authored" ? `a:${ref.pageId}@${ref.revision}` : `d:${ref.documentId}#${ref.contentHash}`;
}

/** Only the ref fields, so a hit or evidence item can be cited as sent. */
export function bareRef(ref) {
  return ref.source === "authored"
    ? { source: "authored", pageId: ref.pageId, revision: ref.revision }
    : { source: "document", documentId: ref.documentId, contentHash: ref.contentHash };
}

const DAILY_SLUG = /^daily-\d{4}-\d{2}-\d{2}$/;

/**
 * Whether a result may be cited as evidence (recall's own pages never may).
 * The gateway says so with `citable`; without it, a daily recap page is
 * still recognised by its namespace and slug. The gateway refuses either way.
 */
export function isCitable(hit) {
  if (typeof hit?.citable === "boolean") return hit.citable;
  return !(hit?.namespace === "journal" && DAILY_SLUG.test(hit?.slug ?? ""));
}

/**
 * Where a result or evidence item opens in the portal, or null when it has
 * nowhere to go. Journal entries open on their day; other authored records
 * open in Memory; documents open in the document view.
 */
export function openTarget(item, scope) {
  const ref = item?.ref ?? item;
  if (!isEvidenceRef(ref)) return null;
  if (ref.source === "document") return { kind: "document", href: `/portal/doc/${encodeURIComponent(ref.documentId)}` };
  const journal = scope === "journal" || item?.namespace === "journal" || item?.kind === "journal";
  if (journal && isDay(item?.occurredOn)) return { kind: "journal", href: `/portal/journal/${item.occurredOn}` };
  return { kind: "memory", id: ref.pageId, href: `/portal/memory/${encodeURIComponent(ref.pageId)}` };
}

// ── evidence and suggestions ────────────────────────────────────────

/** Counts of evidence by status, and whether all of it still reads as cited. */
export function evidenceSummary(evidence) {
  const counts = { current: 0, changed: 0, withdrawn: 0 };
  for (const item of evidence ?? []) if (counts[item.status] !== undefined) counts[item.status] += 1;
  const total = counts.current + counts.changed + counts.withdrawn;
  return { ...counts, total, allCurrent: total > 0 && counts.current === total };
}

/**
 * Whether the owner may accept a suggestion as it stands: it is pending and
 * every piece of its evidence is still current. Anything else fails closed.
 */
export function canAccept(proposal) {
  return proposal?.status === "pending" && evidenceSummary(proposal.evidence).allCurrent;
}

/** Whether the owner may still reject (dismiss) a suggestion. */
export function canReject(proposal) {
  return proposal?.status === "pending" || proposal?.status === "stale";
}

/** Suggestions split into what waits for review and what was decided. */
export function groupProposals(proposals) {
  const review = [];
  const decided = [];
  for (const proposal of proposals) {
    (proposal.status === "pending" || proposal.status === "stale" ? review : decided).push(proposal);
  }
  const newest = (a, b) => (b.decidedAt ?? b.createdAt) - (a.decidedAt ?? a.createdAt) || a.id.localeCompare(b.id);
  // Acceptable suggestions first, then ones whose evidence moved on.
  review.sort((a, b) => Number(canAccept(b)) - Number(canAccept(a)) || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  decided.sort(newest);
  return { review, decided };
}

/**
 * The accept command with only what the owner changed. Unchanged fields are
 * left out, so the gateway keeps the suggestion's own words.
 */
export function acceptCommand(proposal, draft = {}) {
  const command = { id: proposal.id };
  const title = typeof draft.title === "string" ? draft.title.trim() : proposal.title;
  if (title && title !== proposal.title) command.title = title;
  if (typeof draft.markdown === "string" && draft.markdown.trim() && draft.markdown !== proposal.markdown) command.markdown = draft.markdown;
  if (draft.kind && draft.kind !== proposal.kind && PROPOSAL_KINDS.includes(draft.kind)) command.kind = draft.kind;
  return command;
}

/** Problems with an owner's edits or a new suggestion, as message keys; empty when valid. */
export function proposalDraftProblems({ title = "", markdown = "", kind = "" }, { requireMarkdown = false } = {}) {
  const problems = {};
  const cleanTitle = title.trim();
  if (!cleanTitle) problems.title = "recall.validation.required";
  else if ([...cleanTitle].length > PROPOSAL_TITLE_MAX) problems.title = "recall.validation.tooLong";
  if (requireMarkdown && !markdown.trim()) problems.markdown = "recall.validation.required";
  else if (markdown.length > PROPOSAL_MARKDOWN_MAX) problems.markdown = "recall.validation.tooLong";
  if (!PROPOSAL_KINDS.includes(kind)) problems.kind = "recall.validation.required";
  return problems;
}

/** A starting draft for suggesting a memory from a search result. */
export function draftFromHit(hit) {
  const title = [...String(hit.title ?? "").trim()].slice(0, PROPOSAL_TITLE_MAX).join("");
  return { kind: "fact", title, markdown: String(hit.snippet ?? "").trim() || title };
}

/** The propose command for a draft citing one result. */
export function proposeCommand(draft, hit) {
  return {
    kind: draft.kind,
    title: draft.title.trim(),
    markdown: draft.markdown.trim() ? draft.markdown : draft.title.trim(),
    evidence: [bareRef(hit.ref)],
  };
}

/**
 * Where a Memory record came from, when recall wrote it, or null for every
 * other record. The gateway stores `{ origin, proposalId, evidenceCount }`
 * on the page and keeps the refs on the accepted proposal (see
 * `acceptedEvidence`); refs stored on the page itself are used when present.
 * Only well-formed refs are kept.
 */
export function recordProvenance(page) {
  const metadata = isObject(page?.metadata) ? page.metadata : null;
  if (metadata?.origin !== "recall-proposal") return null;
  const evidence = Array.isArray(metadata.evidence) ? metadata.evidence.filter(isEvidenceRef).map(bareRef) : [];
  const evidenceCount = Number.isInteger(metadata.evidenceCount) && metadata.evidenceCount >= 0
    ? metadata.evidenceCount
    : evidence.length;
  return { proposalId: isText(metadata.proposalId) ? metadata.proposalId : null, evidence, evidenceCount };
}

/**
 * The refs of the accepted proposal that wrote a record: the one with that
 * proposal id, or else the one that names the page. Empty when neither is
 * in the list.
 */
export function acceptedEvidence(proposals, proposalId, pageId) {
  const list = Array.isArray(proposals) ? proposals : [];
  const accepted = list.filter((proposal) => proposal?.status === "accepted");
  const match = (proposalId && accepted.find((proposal) => proposal.id === proposalId))
    || (pageId && accepted.find((proposal) => proposal.pageId === pageId));
  return match && Array.isArray(match.evidence) ? match.evidence.filter(isEvidenceRef).map(bareRef) : [];
}

/** Whether a record is a recap recall wrote, and the day it covers. */
export function recapOf(page) {
  const metadata = isObject(page?.metadata) ? page.metadata : null;
  if (metadata?.origin !== "recall-daily") return null;
  return { date: isDay(metadata.date) ? metadata.date : null, itemCount: Number.isInteger(metadata.itemCount) ? metadata.itemCount : null };
}

// ── calendar days in the recap's time zone ──────────────────────────

/**
 * The calendar day of `now` in an IANA time zone, YYYY-MM-DD, or null when
 * the zone is unknown to this browser. A machine key, so the digits are
 * read from the parts rather than from a localized string.
 */
export function dayIn(timeZone, now = new Date()) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", numberingSystem: "latn" }).formatToParts(now);
  } catch {
    return null;
  }
  const get = (type) => parts.find((part) => part.type === type)?.value;
  const day = `${get("year")}-${get("month")}-${get("day")}`;
  return isDay(day) ? day : null;
}

/** The browser's own IANA time zone, or "UTC" when it cannot say. */
export function browserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function dayNumber(day) {
  const [, y, m, d] = DAY_RE.exec(day).map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

/**
 * What the recap can do for `day`, given today in its time zone:
 * "future" (today or later: the day has not finished), "recent" (a finished
 * day the owner may still ask a recap for), or "old" (too far back).
 */
export function recapWindow(day, today) {
  if (!isDay(day) || !isDay(today)) return "old";
  const age = dayNumber(today) - dayNumber(day);
  if (age <= 0) return "future";
  return age <= DIGEST_DAYS_BACK ? "recent" : "old";
}

// ── the newest request wins ─────────────────────────────────────────

/**
 * A guard for one stream of requests: `begin()` aborts the one before and
 * returns a ticket whose `current()` is true only while it is the newest
 * and not cancelled. Answers to older requests are dropped, so a slow first
 * search can never replace the results of a later one, and nothing arrives
 * after `cancel()` (on unmount, or when the context changed).
 */
export function createLatest() {
  let serial = 0;
  let controller = null;
  return {
    begin() {
      controller?.abort();
      const mine = ++serial;
      const ownController = typeof AbortController === "function" ? new AbortController() : null;
      controller = ownController;
      return {
        signal: ownController?.signal,
        current: () => mine === serial,
      };
    },
    cancel() {
      serial += 1;
      controller?.abort();
      controller = null;
    },
  };
}

/** Whether a failure is the abort of a request the panel no longer wants. */
export function isAbort(error) {
  return error?.name === "AbortError";
}
