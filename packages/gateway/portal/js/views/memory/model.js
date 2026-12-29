// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

// Pure rules for Memory and Journal, the owner's everyday view of authored
// records: what the gateway says it supports, the kind and visibility of a
// record (legacy records have neither), the names the portal chooses so the
// owner never has to, calendar days, and relationships between records.
// The gateway still validates everything; nothing here widens what it allows.

import { NAME_MAX, TITLE_MAX, newRequestId, suggestSlug } from "../authored/model.js";

/** Kinds the Memory page offers, in the order the owner sees them. */
export const MEMORY_KINDS = Object.freeze(["fact", "preference", "note", "person", "company", "commitment", "decision"]);
/** The one kind that lives in the Journal instead. */
export const JOURNAL_KIND = "journal";
const KNOWN_KINDS = new Set([...MEMORY_KINDS, JOURNAL_KIND]);
/** A record written before kinds existed is a decision. */
const LEGACY_KIND = "decision";

/** Where the portal files new records; the owner never sees these names. */
export const MEMORY_NAMESPACE = "memory";
export const JOURNAL_NAMESPACE = "journal";

/** Relationship names offered in the picker; any other is shown as written. */
export const COMMON_PREDICATES = Object.freeze([
  "related_to", "about", "part_of", "works_at", "knows", "founded", "invested_in", "advises", "depends_on", "mentions",
]);
const PREDICATE_MAX = 64;
export const EDGE_LABEL_MAX = 200;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * What the portal may offer beyond the plain editor, read only from the
 * gateway's capability description. Anything not advertised stays off:
 * typed records need a `kinds` list, the Journal needs `journal` in it, and
 * related items need the `graph` query and both `link` and `unlink`.
 * Null capabilities (no authored module) give null.
 */
export function memoryFeatures(capabilities) {
  if (!capabilities || typeof capabilities !== "object") return null;
  const advertised = Array.isArray(capabilities.kinds)
    ? capabilities.kinds.filter((kind) => typeof kind === "string" && KNOWN_KINDS.has(kind))
    : [];
  const typed = advertised.some((kind) => kind !== LEGACY_KIND);
  const kinds = typed ? MEMORY_KINDS.filter((kind) => advertised.includes(kind)) : [LEGACY_KIND];
  const query = Array.isArray(capabilities.query) ? capabilities.query : [];
  const command = Array.isArray(capabilities.command) ? capabilities.command : [];
  return Object.freeze({
    typed,
    kinds: Object.freeze(kinds),
    journal: typed && advertised.includes(JOURNAL_KIND),
    graph: query.includes("graph") && command.includes("link") && command.includes("unlink"),
  });
}

/** The kind a record shows as; unknown values are kept apart, never guessed. */
export function kindOf(page) {
  if (page?.kind == null) return LEGACY_KIND;
  return KNOWN_KINDS.has(page.kind) ? page.kind : "other";
}

/** Who may read a record: legacy records are shared, typed ones say. */
export function visibilityOf(page) {
  if (page?.visibility === "owner" || page?.visibility === "shared") return page.visibility;
  return page?.kind == null ? "shared" : "owner";
}

/** The calendar day a record is about: its `occurredOn`, else the local day it was created. */
export function dayOf(page) {
  if (isDay(page?.occurredOn)) return page.occurredOn;
  return Number.isFinite(page?.createdAt) ? dayKey(new Date(page.createdAt)) : null;
}

function randomSuffix(makeId = newRequestId) {
  return makeId().replace(/[^0-9a-f]/g, "").slice(0, 8);
}

/**
 * A slug for a new memory: words from the title, then a random suffix so two
 * memories with the same title never collide. Titles with no ASCII letters
 * fall back to the kind.
 */
export function memorySlug(title, kind, makeId) {
  const suffix = randomSuffix(makeId);
  const base = suggestSlug(title).slice(0, NAME_MAX - suffix.length - 1).replace(/-+$/g, "") || kind || "memory";
  return `${base}-${suffix}`;
}

/** A slug for a journal entry: its day and a random suffix. */
export function journalSlug(day, makeId) {
  return `${day}-${randomSuffix(makeId)}`;
}

/**
 * A title for a journal entry from what was written: its first non-empty
 * line without Markdown markers, shortened to `max` characters. Empty when
 * the text has nothing to use, so the caller can supply a dated title.
 */
export function journalTitle(text, max = 80) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|>\s*|\d+[.)]\s+)/, "").replace(/[*_`~]+/g, "").trim())
    .find(Boolean) ?? "";
  const chars = [...line];
  const limit = Math.min(max, TITLE_MAX);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join("").trimEnd()}…` : line;
}

// ── calendar days ────────────────────────────────────────────────────

/** Whether a value is a real calendar day written YYYY-MM-DD. */
export function isDay(value) {
  if (typeof value !== "string") return false;
  const match = DAY_RE.exec(value);
  if (!match) return false;
  const [, y, m, d] = match.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** The local calendar day of a moment, YYYY-MM-DD. */
export function dayKey(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The day `delta` days after `day` (negative goes back). */
export function shiftDay(day, delta) {
  const [, y, m, d] = DAY_RE.exec(day).map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + delta));
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** Noon on a day in local time, for formatting it in the active language. */
export function dayDate(day) {
  const [, y, m, d] = DAY_RE.exec(day).map(Number);
  return new Date(y, m - 1, d, 12);
}

/**
 * Journal entries grouped by day, newest day first and each day's entries in
 * the order they were written. Forgotten entries are left out unless asked for.
 */
export function groupByDay(pages, { showForgotten = false } = {}) {
  const days = new Map();
  for (const page of pages) {
    if (page.archived && !showForgotten) continue;
    const day = dayOf(page);
    if (!day) continue;
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(page);
  }
  return [...days.entries()]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([day, entries]) => ({ day, entries: entries.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)) }));
}

/** The nearest day before (`-1`) or after (`1`) `day` that has entries, or null. */
export function adjacentDay(groups, day, direction) {
  const days = groups.map((group) => group.day).filter((value) => (direction < 0 ? value < day : value > day));
  if (!days.length) return null;
  return direction < 0 ? days.reduce((a, b) => (a > b ? a : b)) : days.reduce((a, b) => (a < b ? a : b));
}

// ── the memory list ──────────────────────────────────────────────────

/** Whether a record belongs on the Memory page (everything but journal entries). */
export function isMemory(page) {
  return kindOf(page) !== JOURNAL_KIND;
}

/**
 * The memories to show: one kind or all, the active ones or only the
 * forgotten ones, matching every word of the text in the title or text,
 * newest edit first.
 */
export function filterMemory(pages, { kind = "", text = "", forgotten = false } = {}) {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return pages
    .filter(isMemory)
    .filter((page) => page.archived === forgotten)
    .filter((page) => !kind || kindOf(page) === kind)
    .filter((page) => {
      if (!words.length) return true;
      const haystack = `${page.title}\n${page.markdown}`.toLowerCase();
      return words.every((word) => haystack.includes(word));
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

/** How many active memories of each kind, for the kind chips. */
export function kindCounts(pages) {
  const counts = {};
  for (const page of pages) {
    if (!isMemory(page) || page.archived) continue;
    const kind = kindOf(page);
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

/** A first paragraph of plain text for a list row. */
export function excerpt(markdown, max = 160) {
  const text = String(markdown ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|>\s*)/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : text;
}

/**
 * The create command for a new memory or journal entry. Typed gateways get
 * the kind, an owner-only visibility unless sharing was chosen, and the day;
 * a gateway without typed records gets exactly the legacy fields.
 */
export function createCommand({ kind, title, markdown, occurredOn = null, shared = false, reason = "" }, features, makeId) {
  const journal = kind === JOURNAL_KIND;
  const typed = Boolean(features?.typed);
  if (journal && !features?.journal) throw new Error("journal not supported");
  if (!typed && kind !== LEGACY_KIND) throw new Error("typed records not supported");
  const text = markdown.trim() ? markdown : title;
  return {
    op: "create",
    namespace: journal ? JOURNAL_NAMESPACE : MEMORY_NAMESPACE,
    slug: journal ? journalSlug(occurredOn, makeId) : memorySlug(title, kind, makeId),
    title,
    markdown: text,
    ...(typed ? { kind, visibility: shared ? "shared" : "owner" } : {}),
    ...(typed && occurredOn ? { occurredOn } : {}),
    ...(reason.trim() ? { reason: reason.trim() } : {}),
  };
}

// ── relationships ────────────────────────────────────────────────────

/**
 * A relationship name the store accepts, from what the owner typed: lowercase
 * ASCII letters, digits and underscores, starting with a letter. Null when
 * nothing usable is left.
 */
export function normalizePredicate(value) {
  let predicate = String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[_0-9]+|_+$/g, "")
    .slice(0, PREDICATE_MAX)
    .replace(/_+$/g, "");
  return predicate || null;
}

/** One edge as seen from `selfId`: which way it points and the record at the other end. */
export function edgeFrom(edge, selfId) {
  const outgoing = edge.fromId === selfId;
  return { outgoing, otherId: outgoing ? edge.toId : edge.fromId };
}

/** A stable identity for an edge (its endpoints, name and start day). */
export function edgeKey(edge) {
  return [edge.fromId, edge.predicate, edge.toId, edge.validFrom ?? ""].join("\u0000");
}

/** Problems with a validity range, as message keys; empty when valid. */
export function rangeProblems({ validFrom = "", validTo = "" }) {
  const problems = {};
  if (validFrom && !isDay(validFrom)) problems.validFrom = "memory.validation.day";
  if (validTo && !isDay(validTo)) problems.validTo = "memory.validation.day";
  if (!problems.validFrom && !problems.validTo && validFrom && validTo && validFrom > validTo) {
    problems.validTo = "memory.validation.rangeOrder";
  }
  return problems;
}

/**
 * The link command for a new relationship from `source`. Only what was given
 * is sent; the gateway's default visibility (owner only) applies.
 */
export function linkCommand(source, { toId, predicate, label = "", validFrom = "", validTo = "" }) {
  const cleanLabel = label.trim();
  return {
    op: "link",
    id: source.id,
    expectedRevision: source.revision,
    toId,
    predicate,
    ...(cleanLabel ? { label: cleanLabel } : {}),
    ...(validFrom ? { validFrom } : {}),
    ...(validTo ? { validTo } : {}),
  };
}

/** The unlink command for an existing edge, sent by the record it starts at. */
export function unlinkCommand(edge, sourceRevision) {
  return {
    op: "unlink",
    id: edge.fromId,
    expectedRevision: sourceRevision,
    toId: edge.toId,
    predicate: edge.predicate,
    ...(edge.validFrom ? { validFrom: edge.validFrom } : {}),
  };
}
