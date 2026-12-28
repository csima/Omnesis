// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

// Pure rules for the authored-records editor: the client-side mirror of the
// contract's validation (the gateway still decides), line comparison between
// revisions, list filtering, and the retry identity of a command.

export const NAME_MAX = 80;
export const TITLE_MAX = 200;
export const MARKDOWN_MAX = 65536;
/** The store's bound on a revision's reason, counted as the browser's `maxLength` counts. */
export const REASON_MAX = 500;
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Problems with one namespace or slug, as message keys; empty when valid. */
export function nameProblem(value) {
  if (!value) return "authored.validation.required";
  if (value.length > NAME_MAX) return "authored.validation.nameTooLong";
  if (!NAME_RE.test(value)) return "authored.validation.nameShape";
  return null;
}

/** Problems with a title; the contract counts characters, not bytes. */
export function titleProblem(value) {
  const length = [...(value ?? "")].length;
  if (length === 0 || !value.trim()) return "authored.validation.required";
  if (length > TITLE_MAX) return "authored.validation.titleTooLong";
  return null;
}

function markdownProblem(value) {
  const length = [...(value ?? "")].length;
  if (length === 0 || !value.trim()) return "authored.validation.required";
  if (length > MARKDOWN_MAX) return "authored.validation.markdownTooLong";
  return null;
}

/**
 * Field problems for a draft. `create` checks the immutable names too; an
 * edit only checks what it can change.
 */
export function draftProblems(draft, { create = false } = {}) {
  const problems = {};
  if (create) {
    const namespace = nameProblem(draft.namespace);
    if (namespace) problems.namespace = namespace;
    const slug = nameProblem(draft.slug);
    if (slug) problems.slug = slug;
  }
  const title = titleProblem(draft.title);
  if (title) problems.title = title;
  const markdown = markdownProblem(draft.markdown);
  if (markdown) problems.markdown = markdown;
  return problems;
}

/** A slug suggested from a title: lowercase ASCII words joined by hyphens. */
export function suggestSlug(title) {
  const slug = String(title ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, NAME_MAX)
    .replace(/-+$/g, "");
  return slug;
}

/** Whether an edit draft differs from the record it started from. */
export function isDirty(draft, base) {
  if (!draft || !base) return false;
  return draft.title !== base.title || draft.markdown !== base.markdown;
}

/** Namespaces present in a list, sorted, for the filter. */
export function namespacesOf(pages) {
  return [...new Set(pages.map((page) => page.namespace))].sort();
}

/**
 * The records to show: active ones unless archived are asked for, matching
 * every word of the text filter in title, slug or namespace, newest edit first.
 */
export function filterPages(pages, { text = "", namespace = "", showArchived = false } = {}) {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return pages
    .filter((page) => showArchived || !page.archived)
    .filter((page) => !namespace || page.namespace === namespace)
    .filter((page) => {
      if (!words.length) return true;
      const haystack = `${page.title}\n${page.slug}\n${page.namespace}`.toLowerCase();
      return words.every((word) => haystack.includes(word));
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug));
}

/**
 * Line comparison of two texts (longest common subsequence). Each row is
 * `{ kind: "same" | "added" | "removed", text, oldLine, newLine }`.
 * Very large inputs fall back to removing every old line and adding every new
 * one, so a comparison never stalls the page.
 */
export function diffLines(before, after, { maxCells = 4_000_000 } = {}) {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }
  const rows = [];
  for (let i = 0; i < start; i += 1) rows.push({ kind: "same", text: a[i], oldLine: i + 1, newLine: i + 1 });
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length > maxCells) {
    midA.forEach((text, i) => rows.push({ kind: "removed", text, oldLine: start + i + 1, newLine: null }));
    midB.forEach((text, i) => rows.push({ kind: "added", text, oldLine: null, newLine: start + i + 1 }));
  } else {
    const n = midA.length;
    const m = midB.length;
    const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i][j] = midA[i] === midB[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        rows.push({ kind: "same", text: midA[i], oldLine: start + i + 1, newLine: start + j + 1 });
        i += 1; j += 1;
      } else if (j < m && (i === n || table[i][j + 1] >= table[i + 1][j])) {
        rows.push({ kind: "added", text: midB[j], oldLine: null, newLine: start + j + 1 });
        j += 1;
      } else {
        rows.push({ kind: "removed", text: midA[i], oldLine: start + i + 1, newLine: null });
        i += 1;
      }
    }
  }
  const shift = endB - endA;
  for (let i = endA; i < a.length; i += 1) rows.push({ kind: "same", text: a[i], oldLine: i + 1, newLine: i + shift + 1 });
  return rows;
}

function splitLines(text) {
  const value = String(text ?? "");
  return value === "" ? [] : value.replace(/\r\n?/g, "\n").split("\n");
}

/** Counts of added and removed lines in a comparison. */
export function diffSummary(rows) {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === "added") added += 1;
    else if (row.kind === "removed") removed += 1;
  }
  return { added, removed };
}

/**
 * Only the changed lines and `context` lines around them; runs of unchanged
 * lines between become `{ kind: "gap", count }`.
 */
export function collapseUnchanged(rows, context = 3) {
  const keep = rows.map(() => false);
  rows.forEach((row, index) => {
    if (row.kind === "same") return;
    for (let k = Math.max(0, index - context); k <= Math.min(rows.length - 1, index + context); k += 1) keep[k] = true;
  });
  const out = [];
  let gap = 0;
  rows.forEach((row, index) => {
    if (keep[index]) {
      if (gap) out.push({ kind: "gap", count: gap });
      gap = 0;
      out.push(row);
    } else {
      gap += 1;
    }
  });
  if (gap) out.push({ kind: "gap", count: gap });
  return out;
}

/** A command's identity for retry: the operation and every field it sends. */
export function commandFingerprint(command) {
  const { requestId: _requestId, ...rest } = command;
  return JSON.stringify(Object.keys(rest).sort().map((key) => [key, rest[key]]));
}

/**
 * Remembers the requestId of the last command that may not have landed, so
 * resending the same change replays it instead of applying it twice. Any
 * change to the command, a success, or a definite refusal starts fresh.
 */
export function createRetryIntent(makeId = newRequestId) {
  let pending = null;
  return {
    /** The command to send, reusing the requestId when it is a retry. */
    prepare(command) {
      const fingerprint = commandFingerprint(command);
      const requestId = pending?.fingerprint === fingerprint ? pending.requestId : makeId();
      pending = { fingerprint, requestId };
      return { ...command, requestId };
    },
    /** Call after the outcome is known; keeps the id only when it may not have landed. */
    settle(retryable) {
      if (!retryable) pending = null;
    },
    get pendingRequestId() {
      return pending?.requestId ?? null;
    },
  };
}

/** A version-4 UUID; `crypto.randomUUID` is missing outside secure contexts. */
export function newRequestId() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The revision shown as the "before" side by default: the one just below. */
export function previousRevision(history, revision) {
  const older = history.filter((page) => page.revision < revision).map((page) => page.revision);
  return older.length ? Math.max(...older) : null;
}

/**
 * Who saved a history revision and why, when the gateway said so. Only the
 * owner's history carries these; anything that is not a non-empty string is
 * left out. Null when there is nothing to show.
 */
export function revisionAuthorship(revision) {
  const actorId = typeof revision?.actorId === "string" && revision.actorId ? revision.actorId : null;
  const reason = typeof revision?.reason === "string" && revision.reason.trim() ? revision.reason : null;
  return actorId || reason ? { actorId, reason } : null;
}
