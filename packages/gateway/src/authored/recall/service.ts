// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Recall for the owner: the reads behind `POST /api/authored/v1/recall/query`
 * and the commands behind `/recall/command`. Reads run on the reader handle;
 * every command is one writer task (`writeRecall`).
 *
 * The owner reads everything the owner may read: active Memory and Journal
 * pages and the readable Omnesis corpus. Agents never come through here;
 * their tool (`mcp.ts`) reads authored pages only, under their own grants.
 */

import { createLogger, hostTimeZone, normalizeTimeZone } from "@omnesis/core";

import { AuthoredError } from "../domain/errors.js";
import { createDailyRunner } from "./daily.js";
import { revalidateEvidence } from "./evidence.js";
import { recallEnabled } from "./flag.js";
import {
  OWNER_VIEWER,
  queryTerms,
  refKey,
  searchAuthoredPages,
  typedRecordsAvailable,
} from "./pages.js";
import { documentHits, type RecallDocumentSearch } from "./sources.js";
import {
  listRecallProposals,
  readDailyStatus,
  readRecallSettings,
  type RecallWriterCommand,
  type RecallWriterResult,
} from "./store.js";
import { addDays, latestCompletedDay, localDay } from "./time.js";
import {
  RECALL_LIMITS,
  RECALL_PROPOSAL_KINDS,
  RECALL_SCOPES,
  type RecallDailyStatus,
  type RecallHit,
  type RecallScope,
  type RecallSettings,
} from "./types.js";
import type { RecallDigestEngine } from "./digest-port.js";
import type { RecallCommandBody, RecallQueryBody } from "./schemas.js";
import type { AuthoredActor } from "../domain/types.js";
import type { Db } from "../../data/types.js";

const log = createLogger("gateway:authored-recall");

const OWNER: AuthoredActor = Object.freeze({
  id: "owner",
  owner: true,
  namespaces: [],
  write: true,
}) as AuthoredActor;

/** Reciprocal-rank fusion constant: small, so one lane's top hit still leads. */
const FUSION_K = 10;
/** Corpus candidates asked for, per result wanted. */
const SOURCE_OVERFETCH = 2;
const SOURCE_CANDIDATES_MAX = 100;

export type RecallSourceStatus = "ok" | "unavailable" | "skipped";

export interface RecallServiceDeps {
  /** The reader handle. */
  db: Db;
  /** One recall command through the single writer. */
  write: (actor: AuthoredActor, command: RecallWriterCommand) => Promise<RecallWriterResult>;
  /** The owner's corpus search; absent, the sources scope is `unavailable`. */
  documents?: RecallDocumentSearch;
  engine?: RecallDigestEngine;
  now?: () => number;
  /** The zone used until the owner chooses one. */
  defaultTimeZone?: () => string;
}

export interface RecallService {
  query(body: RecallQueryBody, signal?: AbortSignal): Promise<Record<string, unknown>>;
  command(body: RecallCommandBody): Promise<Record<string, unknown>>;
}

/** Fuses ranked lists by reciprocal rank; deterministic on ties. */
export function fuseHits(lanes: ReadonlyArray<readonly RecallHit[]>, limit: number): RecallHit[] {
  const fused = new Map<string, RecallHit>();
  for (const lane of lanes) {
    lane.forEach((hit, rank) => {
      const key = refKey(hit);
      const score = 1 / (FUSION_K + rank + 1);
      const prior = fused.get(key);
      if (prior) prior.score += score;
      else fused.set(key, { ...hit, score });
    });
  }
  return [...fused.values()]
    .map((hit) => ({ ...hit, score: Math.round(hit.score * 1e6) / 1e6 }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.updatedAt - a.updatedAt ||
        (refKey(a) < refKey(b) ? -1 : refKey(a) > refKey(b) ? 1 : 0),
    )
    .slice(0, limit);
}

export function createRecallService(deps: RecallServiceDeps): RecallService {
  const now = deps.now ?? Date.now;
  const fallbackZone = () => normalizeTimeZone(deps.defaultTimeZone?.() ?? hostTimeZone()) ?? "UTC";
  const settings = (): RecallSettings => readRecallSettings(deps.db, fallbackZone());
  const daily = createDailyRunner({
    db: deps.db,
    write: async (command) => {
      const result = await deps.write(OWNER, command);
      if (!("daily" in result)) throw new Error("unexpected recall writer result");
      return result.daily;
    },
    ...(deps.engine ? { engine: deps.engine } : {}),
  });

  function requireEnabled(): void {
    if (!recallEnabled())
      throw new AuthoredError("AUTHORED_FORBIDDEN", "authored recall is disabled");
  }

  /**
   * The automatic digest of the latest completed day, when the owner opted
   * in. Runs on read, once per day; a failure is logged and never fails the
   * read that triggered it.
   */
  async function ensureDaily(): Promise<RecallDailyStatus | undefined> {
    const current = settings();
    if (!current.daily) return undefined;
    const day = latestCompletedDay(now(), current.timeZone);
    const existing = readDailyStatus(deps.db, day);
    if (existing) return existing;
    if (!typedRecordsAvailable(deps.db)) return undefined;
    try {
      return await daily.run(day, current.timeZone);
    } catch (error) {
      log.warn(
        `daily ${day} failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      );
      return undefined;
    }
  }

  function statusOf(day: string, enabled: boolean): RecallDailyStatus {
    return (
      readDailyStatus(deps.db, day) ?? {
        date: day,
        status: enabled ? "missing" : "disabled",
        proposalIds: [],
        itemCount: 0,
      }
    );
  }

  async function search(
    body: Extract<RecallQueryBody, { op: "search" }>,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>> {
    const scopes = new Set<RecallScope>(
      (body.scopes as RecallScope[] | undefined) ?? RECALL_SCOPES,
    );
    const limit = body.limit ?? RECALL_LIMITS.resultsDefault;
    const terms = queryTerms(body.text);
    const from = body.from;
    const to = body.to;
    if (from !== undefined && to !== undefined && from > to)
      throw new AuthoredError("AUTHORED_INVALID", "from must not be after to");
    const authored = searchAuthoredPages(deps.db, OWNER_VIEWER, {
      terms,
      scopes,
      limit,
      ...(body.kind !== undefined ? { kind: body.kind } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    });
    const memory = authored.filter((hit) => hit.scope === "memory");
    const journal = authored.filter((hit) => hit.scope === "journal");

    let sourcesStatus: RecallSourceStatus = "skipped";
    let documents: RecallHit[] = [];
    // A kind names an authored record; the corpus has none.
    if (scopes.has("sources") && body.kind === undefined && terms.length > 0) {
      if (!deps.documents) {
        sourcesStatus = "unavailable";
      } else {
        try {
          const candidates = await deps.documents.search(
            body.text,
            Math.min(limit * SOURCE_OVERFETCH, SOURCE_CANDIDATES_MAX),
            signal,
          );
          const zone = settings().timeZone;
          documents = documentHits(deps.db, candidates, terms).filter((hit) => {
            const day = localDay(hit.createdAt ?? hit.updatedAt, zone);
            return (from === undefined || day >= from) && (to === undefined || day <= to);
          });
          sourcesStatus = "ok";
        } catch (error) {
          signal?.throwIfAborted();
          log.warn(
            `sources search failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
          );
          sourcesStatus = "unavailable";
        }
      }
    }
    const hits = fuseHits([memory, journal, documents], limit);
    const status = await ensureDaily();
    return {
      hits,
      sources: {
        memory: scopes.has("memory") ? "ok" : "skipped",
        journal: scopes.has("journal") ? "ok" : "skipped",
        sources: sourcesStatus,
      },
      ...(status ? { daily: status } : {}),
    };
  }

  return {
    async query(body, signal) {
      requireEnabled();
      switch (body.op) {
        case "capabilities":
          return {
            capabilities: {
              version: 1,
              query: ["capabilities", "search", "evidence", "proposals", "daily", "settings"],
              command: ["settings", "propose", "accept", "reject", "digest"],
              scopes: RECALL_SCOPES,
              sourcesAvailable: deps.documents !== undefined,
              /** False until the store keeps typed records: recall then writes nothing. */
              typedRecords: typedRecordsAvailable(deps.db),
              kinds: RECALL_PROPOSAL_KINDS,
              limits: {
                text: RECALL_LIMITS.textMax,
                results: RECALL_LIMITS.resultsMax,
                evidence: RECALL_LIMITS.evidenceMax,
                proposals: RECALL_LIMITS.proposalsMax,
                digestDaysBack: RECALL_LIMITS.digestDaysBack,
              },
            },
          };
        case "search":
          return search(body, signal);
        case "evidence":
          return { evidence: revalidateEvidence(deps.db, body.refs, OWNER_VIEWER) };
        case "proposals": {
          const status = await ensureDaily();
          return {
            proposals: listRecallProposals(
              deps.db,
              body.status,
              body.limit ?? RECALL_LIMITS.proposalsDefault,
            ),
            ...(status ? { daily: status } : {}),
          };
        }
        case "daily": {
          const current = settings();
          const latest = latestCompletedDay(now(), current.timeZone);
          const day = body.date ?? latest;
          if (day === latest) await ensureDaily();
          return { daily: statusOf(day, current.daily) };
        }
        case "settings":
          return { settings: settings() };
      }
    },

    async command(body) {
      requireEnabled();
      switch (body.op) {
        case "settings": {
          const timeZone = body.timeZone ?? settings().timeZone;
          const result = await deps.write(OWNER, {
            op: "settings",
            requestId: body.requestId,
            daily: body.daily,
            timeZone,
          });
          return result;
        }
        case "propose":
        case "accept":
        case "reject": {
          const result = await deps.write(OWNER, body);
          log.info(
            `owner ${body.op} proposal=${"proposal" in result ? result.proposal.id : "?"}${"replayed" in result && result.replayed ? " (replayed)" : ""}`,
          );
          return result;
        }
        case "digest": {
          const current = settings();
          const latest = latestCompletedDay(now(), current.timeZone);
          const earliest = addDays(latest, -(RECALL_LIMITS.digestDaysBack - 1));
          if (body.date > latest || body.date < earliest)
            throw new AuthoredError(
              "AUTHORED_INVALID",
              `date must be a completed day within the last ${RECALL_LIMITS.digestDaysBack} days`,
            );
          const existing = readDailyStatus(deps.db, body.date);
          if (existing) return { daily: existing };
          if (!typedRecordsAvailable(deps.db))
            throw new AuthoredError(
              "AUTHORED_FORBIDDEN",
              "recall writes need typed authored records (owner-only visibility)",
            );
          return { daily: await daily.run(body.date, current.timeZone) };
        }
      }
    },
  };
}
