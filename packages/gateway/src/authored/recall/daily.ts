// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The daily digest's data adapter: it reads one local day's authorized,
 * bounded source rows (the owner's active authored pages changed or dated
 * that day, and the owner's readable Omnesis documents created that day),
 * hands them to the pure digest engine, and turns its output into one writer
 * command — the day's Journal page and the proposed Memory facts.
 *
 * Nothing here calls a model, and nothing here writes: the command goes to
 * the single writer, which revalidates every proposal's evidence under the
 * write lock and records the day so it runs once.
 */

import { createLogger } from "@omnesis/core";

import {
  DIGEST_MARKER,
  recallDigestEngine,
  type RecallDigestEngine,
  type RecallItem,
} from "./digest-port.js";
import { evidenceKey } from "./evidence.js";
import { knownMemory, pagesOfDay } from "./pages.js";
import { documentsOfDay } from "./sources.js";
import { dayWindow, latestCompletedDay } from "./time.js";
import {
  RECALL_LIMITS,
  RECALL_PROPOSAL_KINDS,
  type RecallDailyStatus,
  type RecallEvidenceRef,
  type RecallProposalKind,
} from "./types.js";
import type { RecallDailyProposalInput, RecallWriterCommand } from "./store.js";
import type { Db } from "../../data/types.js";

const log = createLogger("gateway:authored-recall-daily");

/** Known memories handed to the engine only so it does not suggest them again. */
const KNOWN_MEMORY_MAX = 200;
/** The journal page stays well under the authored markdown bound. */
const JOURNAL_MARKDOWN_BUDGET = 60_000;
const SOURCE_LABEL_MAX = 64;

interface DayItems {
  items: RecallItem[];
  /** Every day item's id, mapped to the ref it would be cited by. */
  refs: Map<string, RecallEvidenceRef>;
}

/** The ids recall gives a day's rows. Stable, and never starting with `digest:`. */
export function authoredItemId(pageId: string, revision: number): string {
  return `authored:${pageId}:${revision}`;
}

/** A document's source as the digest reads it: its type, then its id when that adds anything. */
function sourceLabel(type: string, sourceId: string): string {
  const label = !type || sourceId.includes(type) ? sourceId : `${type} ${sourceId}`;
  return label.slice(0, SOURCE_LABEL_MAX) || "source";
}

export function documentItemId(documentId: string): string {
  return `document:${documentId}`;
}

/** One day's authorized source rows, as digest items. */
export function collectDayItems(db: Db, day: string, timeZone: string): DayItems {
  const { startMs, endMs } = dayWindow(day, timeZone);
  const items: RecallItem[] = [];
  const refs = new Map<string, RecallEvidenceRef>();
  for (const page of pagesOfDay(db, day, startMs, endMs)) {
    const id = authoredItemId(page.id, page.revision);
    refs.set(id, { source: "authored", pageId: page.id, revision: page.revision });
    items.push({
      id,
      title: page.title,
      text: page.markdown.slice(0, RECALL_LIMITS.dayItemTextMax),
      timestamp: page.at,
      source: page.journal ? "journal" : "authored",
      kind: page.journal ? "journal" : page.kind,
    });
  }
  for (const doc of documentsOfDay(db, startMs, endMs)) {
    const id = documentItemId(doc.id);
    refs.set(id, { source: "document", documentId: doc.id, contentHash: doc.contentHash });
    items.push({
      id,
      title: doc.title,
      text: doc.text,
      timestamp: doc.at,
      // The engine leaves out sources that name sensitive services, and an
      // opaque source id names none: the label leads with the source's type.
      source: sourceLabel(doc.sourceType, doc.sourceId),
      kind: "document",
    });
  }
  return { items, refs };
}

function clock(atMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(atMs));
}

/** Inline Markdown with its markup characters escaped and on one line. */
function inline(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_[\]<>#|~]/g, (c) => `\\${c}`);
}

function dailyTitle(day: string): string {
  return `Daily summary ${day}`;
}

/** The journal page's body: one line per entry, in the owner's local time. */
export function renderJournal(
  day: string,
  timeZone: string,
  entries: ReadonlyArray<{ title: string; summary: string; timestamp: number; source: string }>,
): string {
  const head = [
    DIGEST_MARKER,
    "",
    `Generated from ${entries.length} ${entries.length === 1 ? "item" : "items"} on ${day} (${inline(timeZone)}). Recall never cites this page as evidence.`,
    "",
  ];
  const lines: string[] = [];
  let length = head.join("\n").length;
  for (const [index, entry] of entries.entries()) {
    const summary = entry.summary ? ` — ${inline(entry.summary)}` : "";
    const line = `- ${clock(entry.timestamp, timeZone)} **${inline(entry.title) || "Untitled"}**${summary} _(${inline(entry.source)})_`;
    if (length + line.length + 1 > JOURNAL_MARKDOWN_BUDGET) {
      lines.push(`- …and ${entries.length - index} more`);
      break;
    }
    lines.push(line);
    length += line.length + 1;
  }
  return [...head, ...lines].join("\n");
}

function isProposalKind(kind: string): kind is RecallProposalKind {
  return (RECALL_PROPOSAL_KINDS as readonly string[]).includes(kind);
}

/**
 * The writer command for one day: read, digest, render. Every cited ref is a
 * row read for this day; anything else the engine names is dropped.
 */
export function buildDailyCommand(
  db: Db,
  day: string,
  timeZone: string,
  engine: RecallDigestEngine = recallDigestEngine,
): Extract<RecallWriterCommand, { op: "daily" }> {
  const { items, refs } = collectDayItems(db, day, timeZone);
  // The day's page lists the day's rows only. Suggestions are drawn with the
  // owner's known memories alongside, so the engine can suppress statements
  // already remembered; those never appear in the page or as evidence.
  const own = engine.buildDay(day, items);
  const entries = own.entries.filter((entry) => refs.has(entry.id));
  const known: RecallItem[] = knownMemory(db, KNOWN_MEMORY_MAX)
    .filter((row) => !refs.has(authoredItemId(row.id, row.revision)))
    .map((row) => ({
      id: `memory:${row.id}:${row.revision}`,
      title: row.title,
      text: row.markdown.slice(0, RECALL_LIMITS.dayItemTextMax),
      timestamp: row.at,
      source: "memory",
      kind: row.kind,
    }));
  const suggestions =
    known.length === 0 ? own.suggestions : engine.buildDay(day, [...items, ...known]).suggestions;

  const sources: RecallEvidenceRef[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const ref = refs.get(entry.id)!;
    const key = evidenceKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(ref);
  }

  const proposals: RecallDailyProposalInput[] = [];
  for (const suggestion of suggestions) {
    if (proposals.length >= RECALL_LIMITS.dayProposalsMax) break;
    if (!isProposalKind(suggestion.kind)) continue;
    const cited = (Array.isArray(suggestion.evidence) ? suggestion.evidence : [])
      .map((id) => refs.get(id))
      .filter((ref): ref is RecallEvidenceRef => ref !== undefined)
      .slice(0, RECALL_LIMITS.evidenceMax);
    if (cited.length === 0) continue;
    proposals.push({
      id: suggestion.id,
      kind: suggestion.kind,
      title: suggestion.title.slice(0, 200),
      markdown: suggestion.markdown,
      evidence: cited,
    });
  }

  return {
    op: "daily",
    day,
    timeZone,
    journal:
      entries.length === 0
        ? null
        : { title: dailyTitle(day), markdown: renderJournal(day, timeZone, entries) },
    sources,
    itemCount: entries.length,
    proposals,
  };
}

export interface DailyRunnerDeps {
  db: Db;
  /** Runs one recall command through the single writer. */
  write: (command: Extract<RecallWriterCommand, { op: "daily" }>) => Promise<RecallDailyStatus>;
  engine?: RecallDigestEngine;
}

/**
 * Runs the digest for a day at most once at a time per process; the writer's
 * ledger makes it once ever.
 */
export function createDailyRunner(deps: DailyRunnerDeps): {
  run(day: string, timeZone: string): Promise<RecallDailyStatus>;
  latest(nowMs: number, timeZone: string): string;
} {
  const inFlight = new Map<string, Promise<RecallDailyStatus>>();
  return {
    run(day, timeZone) {
      const pending = inFlight.get(day);
      if (pending) return pending;
      const started = (async () => {
        const command = buildDailyCommand(deps.db, day, timeZone, deps.engine);
        const status = await deps.write(command);
        log.info(
          `daily ${day}: ${status.status} items=${status.itemCount} proposals=${status.proposalIds.length}`,
        );
        return status;
      })().finally(() => inFlight.delete(day));
      inFlight.set(day, started);
      return started;
    },
    latest: (nowMs, timeZone) => latestCompletedDay(nowMs, timeZone),
  };
}
