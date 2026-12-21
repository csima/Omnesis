// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchDslSchema } from "../dsl/schema.js";
import { loadOntology } from "../universe/paths.js";
import { WatchEngine } from "./engine.js";
import { CountingJudge, ScriptedRecall } from "./providers.js";
import { WatchStateStore } from "./state.js";
import type { BatchMember, SinkBatch } from "./sink-batches.js";
import type { DocEvent, JournalEvent } from "../journal/event.js";

const WATCH = "fictional-calendar-batch";
const DOC = "d0c00000-0000-4000-8000-000000000001";
const START = Date.UTC(2026, 2, 4, 10);
const WINDOW = 300_000;
const ontology = loadOntology();
const watch = watchDslSchema.parse({
  watch: {
    name: WATCH,
    firing_policy: "stays_active",
    ontology_fingerprint: ontology.fingerprint,
    nodes: [
      {
        id: "events",
        type: "source.document_event",
        filter: {
          source: "google-calendar",
          event: ["created", "updated", "deleted"],
          documentType: "calendar-event",
        },
        output_map: { doc_id: "$e.docId", op: "$e.op" },
      },
    ],
    sink: { input: "events", output_map: {} },
  },
}).watch;

function event(
  seq: number,
  op: DocEvent["op"],
  offset = seq,
): JournalEvent & { kind: "doc.event" } {
  const at = new Date(START + offset).toISOString();
  return {
    seq,
    kind: "doc.event",
    occurredAt: at,
    observedAt: at,
    payload: {
      op,
      docId: DOC,
      sourceId: "google-calendar",
      providerId: "google",
      documentType: "calendar-event",
      title: "Invented recurring occurrence",
      contentHash: `fictional-revision-${seq}`,
      semanticTime: at,
      changedFields: op === "updated" ? ["contentHash", "metadata"] : [],
      contentChanged: op === "updated",
      people: [],
      metadata: { extra: { fictionalRevision: seq, cancelled: op === "deleted" } },
    },
  };
}

let directory: string;
let path: string;
let store: WatchStateStore;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "watch-sink-batches-"));
  path = join(directory, "runtime.sqlite");
  store = new WatchStateStore(path);
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(directory, { recursive: true, force: true });
});
function reopen(): void {
  store.close();
  store = new WatchStateStore(path);
}
async function run(journal: JournalEvent[], now: number) {
  return new WatchEngine({
    watch,
    watchId: WATCH,
    ontology,
    journal,
    store,
    analytics: {
      query: async () => {
        throw new Error("stateless fixture must not query analytics");
      },
    },
    judge: new CountingJudge(),
    recall: new ScriptedRecall([], 0),
    timeReachedMs: now,
    sinkBatchWindowMs: WINDOW,
  }).run();
}
function batchPayload(): SinkBatch & { version: 1 } {
  const payload = store.firings(WATCH)[0]?.payload as { journalBatch: SinkBatch & { version: 1 } };
  return payload.journalBatch;
}

describe("durable sink batches across a real SQLite close and reopen", () => {
  it("keeps the original deadline and last-in-window revision after a mid-batch restart", async () => {
    const first = event(1, "created");
    const last = event(2, "updated", WINDOW - 1);
    await run([first], START);
    expect(store.cursor(WATCH)).toBe(1);
    expect(store.firings(WATCH)).toEqual([]);
    reopen();
    await run([first, last], START + WINDOW - 1);
    expect(store.firings(WATCH)).toEqual([]);
    await run([], START + WINDOW);
    expect(store.firings(WATCH)).toHaveLength(1);
    expect(batchPayload()).toMatchObject({ openedAt: START, dueAt: START + WINDOW });
    expect(batchPayload().entries.flatMap((member) => member.revisions)).toEqual([
      { seq: 1, event: first.payload },
      { seq: 2, event: last.payload },
    ]);
    expect(store.cursor(WATCH)).toBe(2);
  });

  it("rolls back member and cursor together when an event fails after cursor mutation", async () => {
    const first = event(1, "created");
    const advance = store.advanceCursor.bind(store);
    vi.spyOn(store, "advanceCursor").mockImplementation((id, seq) => {
      advance(id, seq);
      throw new Error("invented failure after cursor mutation");
    });
    await expect(run([first], START)).rejects.toThrow("invented failure");
    expect(store.open).toBe(false);
    reopen();
    expect(store.cursor(WATCH)).toBe(0);
    expect(store.sinkBatches.due(WATCH, START + WINDOW)).toEqual([]);
    expect(store.pendingBatchFirings(WATCH)).toEqual([]);
    await run([first], START);
    await run([], START + WINDOW);
    expect(batchPayload().entries).toHaveLength(1);
    expect(store.cursor(WATCH)).toBe(1);
  });

  it("rolls back firing and emitted flag together when emission fails", async () => {
    await run([event(1, "created")], START);
    const emitted = store.sinkBatches.emitted.bind(store.sinkBatches);
    vi.spyOn(store.sinkBatches, "emitted").mockImplementation((id, batch) => {
      emitted(id, batch);
      throw new Error("invented failure after emitted flag");
    });
    await expect(run([], START + WINDOW)).rejects.toThrow("invented failure");
    reopen();
    expect(store.firings(WATCH)).toEqual([]);
    expect(store.sinkBatches.due(WATCH, START + WINDOW)).toHaveLength(1);
    expect(store.pendingBatchFirings(WATCH)).toEqual([]);
    await run([], START + WINDOW);
    expect(store.pendingBatchFirings(WATCH)).toHaveLength(1);
  });

  it("recovers an emitted unacknowledged firing and durably removes it from the outbox only on acknowledgment", async () => {
    await run([event(1, "created")], START);
    await run([], START + WINDOW);
    const firing = store.pendingBatchFirings(WATCH)[0];
    const payload = batchPayload();
    reopen();
    expect(store.pendingBatchFirings(WATCH)).toEqual([firing]);
    expect(store.sinkBatches.due(WATCH, START + WINDOW)).toEqual([]);
    await run([], START + 2 * WINDOW);
    expect(store.firings(WATCH)).toHaveLength(1);
    expect(store.pendingBatchFirings(WATCH)).toEqual([firing]);
    store.begin();
    store.sinkBatches.delivered(WATCH, payload.id);
    store.commit();
    reopen();
    expect(store.pendingBatchFirings(WATCH)).toEqual([]);
    expect(store.firings(WATCH)).toHaveLength(1);
    expect(batchPayload()).toEqual(payload);
  });

  it("does not create an extra member or later batch when an old member is replayed", async () => {
    await run([event(1, "created")], START);
    const pending = store.sinkBatches.due(WATCH, START + WINDOW)[0]!;
    const member = pending.entries[0]!;
    store.begin();
    store.sinkBatches.append(WATCH, START + 2 * WINDOW, WINDOW, member);
    store.commit();
    expect(store.sinkBatches.due(WATCH, START + WINDOW)[0]?.entries).toEqual([member]);
    await run([], START + WINDOW);
    store.sinkBatches.delivered(WATCH, pending.id);
    reopen();
    store.begin();
    store.sinkBatches.append(WATCH, START + 3 * WINDOW, WINDOW, member);
    store.commit();
    expect(store.sinkBatches.due(WATCH, START + 4 * WINDOW)).toEqual([]);
    expect(store.firings(WATCH)).toHaveLength(1);
    expect(batchPayload().entries).toEqual([member]);
  });

  it("preserves every revision and cancellation of one document instead of only its final state", async () => {
    const changes = [
      event(1, "created"),
      event(2, "updated"),
      event(3, "updated"),
      event(4, "deleted"),
    ];
    await run(changes, START);
    reopen();
    await run([], START + WINDOW);
    expect(batchPayload().entries.flatMap((member) => member.revisions)).toEqual(
      changes.map((change) => ({ seq: change.seq, event: change.payload })),
    );
    expect(store.firings(WATCH)[0]?.documentIds).toEqual([]);
    expect(store.cursor(WATCH)).toBe(4);
  });

  it("keeps a boundary revision in the next window and never erases the previous window", async () => {
    await run([event(1, "created")], START);
    await run([event(2, "updated", WINDOW)], START + WINDOW);
    expect(store.firings(WATCH)).toHaveLength(1);
    reopen();
    await run([event(3, "deleted", 2 * WINDOW - 1)], START + 2 * WINDOW - 1);
    await run([], START + 2 * WINDOW);
    const batches = store
      .firings(WATCH)
      .map((firing) => (firing.payload as { journalBatch: SinkBatch }).journalBatch.entries);
    expect(batches.map((entries: BatchMember[]) => entries.map((entry) => entry.seq))).toEqual([
      [1],
      [2, 3],
    ]);
    expect(store.pendingBatchFirings(WATCH)).toHaveLength(2);
    expect(store.cursor(WATCH)).toBe(3);
  });
});
