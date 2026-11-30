// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";

import { watchDslSchema } from "../dsl/schema.js";
import { Ontology } from "../ontology/snapshot.js";
import { WatchEngine } from "./engine.js";
import { WatchStateStore } from "./state.js";
import type { JournalEvent } from "../journal/event.js";

const BASE_MS = Date.parse("2026-11-30T12:00:00.000Z");

function iso(offsetMs: number): string {
  return new Date(BASE_MS + offsetMs).toISOString();
}

const ontology = Ontology.parse({
  fingerprint: "fast-skip",
  sources: [],
  analyticsTables: [],
  people: [],
});

describe("WatchEngine fast-skip and batched cursor commits", () => {
  it("batches irrelevant doc.event and doc.indexed events while preserving exact match and timer behavior", async () => {
    const watch = watchDslSchema.parse({
      watch: {
        name: "dm-fast-skip",
        firing_policy: "stays_active",
        nodes: [
          {
            id: "inbound_quo",
            type: "source.document_event",
            filter: {
              source: "quo-messages",
              event: ["created"],
              documentType: "conversation",
              metadata: [{ path: "extra.fromSelf", op: "eq", value: false }],
            },
          },
          {
            id: "wait_batch",
            type: "stateful.wait",
            inputs: { inbound_quo: { role: "arm", key: { batch: "'all'" } } },
            duration: "30 seconds",
            on_collision: "ignore",
          },
        ],
        sink: { input: "wait_batch", output_map: {} },
      },
    }).watch;

    const journal: JournalEvent[] = [];
    let seq = 1;
    for (let i = 0; i < 500; i += 1) {
      journal.push({
        seq: seq++,
        kind: "doc.event",
        occurredAt: iso(i * 10),
        observedAt: iso(i * 10),
        payload: {
          docId: `cal-${i}`,
          sourceId: "google-calendar:alice@example.com",
          op: "updated",
          documentType: "event",
          title: "Sync",
          people: [],
          metadata: { extra: {} },
          contentChanged: false,
          changedFields: ["metadata"],
        },
      });
      journal.push({
        seq: seq++,
        kind: "doc.indexed",
        occurredAt: iso(i * 10 + 5),
        observedAt: iso(i * 10 + 5),
        payload: { docId: `cal-${i}`, indexedAt: iso(i * 10 + 5) },
      });
    }

    const matchSeq = seq++;
    const matchAtMs = 60_000;
    journal.push({
      seq: matchSeq,
      kind: "doc.event",
      occurredAt: iso(matchAtMs),
      observedAt: iso(matchAtMs),
      payload: {
        docId: "quo-1",
        sourceId: "quo-messages:acct-1",
        op: "created",
        documentType: "conversation",
        title: "Inbound message",
        people: [],
        metadata: { extra: { fromSelf: false } },
        contentChanged: true,
        changedFields: ["content"],
      },
    });

    for (let i = 0; i < 500; i += 1) {
      const offset = matchAtMs + 1_000 + i * 100;
      journal.push({
        seq: seq++,
        kind: "doc.indexed",
        occurredAt: iso(offset),
        observedAt: iso(offset),
        payload: { docId: `cal-after-${i}`, indexedAt: iso(offset) },
      });
    }

    const store = new WatchStateStore();
    let transactions = 0;
    const trace = await new WatchEngine({
      watch,
      watchId: "w-fast-skip",
      ontology,
      journal,
      timeReachedMs: BASE_MS + matchAtMs + 60_000,
      analytics: { query: () => Promise.resolve([]) },
      lookupDocument: () => null,
      store,
      serializeWrites: async (work) => {
        transactions += 1;
        return work();
      },
    }).run();

    expect(trace.firings).toHaveLength(1);
    expect(store.cursor("w-fast-skip")).toBe(seq - 1);
    expect(transactions).toBeLessThan(15);
    store.close();
  });
});
