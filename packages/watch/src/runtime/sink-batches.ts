// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import type { Database } from "better-sqlite3";
import type { DocEvent } from "../journal/event.js";

export interface BatchMember {
  seq: number;
  nodeId: string;
  keyHash: string;
  noticedAt: string | null;
  payload: Record<string, unknown>;
  revisions: { seq: number; event: DocEvent }[];
}
export interface SinkBatch {
  id: number;
  openedAt: number;
  dueAt: number;
  entries: BatchMember[];
}

/** Uses the runtime's connection: member insertion, cursor and firing are one commit.
 * Emitted rows remain in an outbox until the delivery anchor acknowledges custody.
 * Never prune these rows here: they are the immutable evidence, including deletions.
 */
export class SinkBatches {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS watch_sink_batches (
        watch_id TEXT NOT NULL, id INTEGER NOT NULL, opened_at INTEGER NOT NULL,
        due_at INTEGER NOT NULL, emitted INTEGER NOT NULL DEFAULT 0,
        delivered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(watch_id,id)
      );
      CREATE TABLE IF NOT EXISTS watch_sink_batch_members (
        watch_id TEXT NOT NULL, batch_id INTEGER NOT NULL, seq INTEGER NOT NULL,
        node_id TEXT NOT NULL, key_hash TEXT NOT NULL, evidence_json TEXT NOT NULL,
        PRIMARY KEY(watch_id,seq,node_id,key_hash)
      );
      CREATE INDEX IF NOT EXISTS watch_sink_batch_members_batch
        ON watch_sink_batch_members(watch_id,batch_id,seq);
    `);
  }
  append(watchId: string, now: number, windowMs: number, entry: BatchMember): void {
    // Replayed member identity is independent of the window chosen on a later run.
    if (
      this.db
        .prepare(
          `SELECT 1 FROM watch_sink_batch_members
      WHERE watch_id=? AND seq=? AND node_id=? AND key_hash=?`,
        )
        .get(watchId, entry.seq, entry.nodeId, entry.keyHash)
    )
      return;
    const pending = this.db
      .prepare(
        `SELECT id FROM watch_sink_batches
      WHERE watch_id=? AND emitted=0 ORDER BY id LIMIT 1`,
      )
      .get(watchId) as { id: number } | undefined;
    const id = pending?.id ?? entry.seq;
    if (!pending)
      this.db
        .prepare(
          `INSERT INTO watch_sink_batches(watch_id,id,opened_at,due_at)
      VALUES(?,?,?,?)`,
        )
        .run(watchId, id, now, now + windowMs);
    this.db
      .prepare(
        `INSERT INTO watch_sink_batch_members
      (watch_id,batch_id,seq,node_id,key_hash,evidence_json) VALUES(?,?,?,?,?,?)`,
      )
      .run(watchId, id, entry.seq, entry.nodeId, entry.keyHash, JSON.stringify(entry));
  }
  due(watchId: string, now: number): SinkBatch[] {
    return (
      this.db
        .prepare(
          `SELECT id,opened_at,due_at FROM watch_sink_batches
      WHERE watch_id=? AND emitted=0 AND due_at<=? ORDER BY id`,
        )
        .all(watchId, now) as { id: number; opened_at: number; due_at: number }[]
    ).map((row) => ({
      id: row.id,
      openedAt: row.opened_at,
      dueAt: row.due_at,
      entries: (
        this.db
          .prepare(
            `SELECT evidence_json FROM watch_sink_batch_members
          WHERE watch_id=? AND batch_id=? ORDER BY seq,node_id,key_hash`,
          )
          .all(watchId, row.id) as { evidence_json: string }[]
      ).map((entry) => JSON.parse(entry.evidence_json) as BatchMember),
    }));
  }
  emitted(watchId: string, id: number): void {
    this.db
      .prepare(`UPDATE watch_sink_batches SET emitted=1 WHERE watch_id=? AND id=?`)
      .run(watchId, id);
  }
  pendingDelivery(watchId: string): number[] {
    return (
      this.db
        .prepare(
          `SELECT id FROM watch_sink_batches
      WHERE watch_id=? AND emitted=1 AND delivered=0 ORDER BY id`,
        )
        .all(watchId) as { id: number }[]
    ).map((r) => r.id);
  }
  delivered(watchId: string, id: number): void {
    this.db
      .prepare(`UPDATE watch_sink_batches SET delivered=1 WHERE watch_id=? AND id=? AND emitted=1`)
      .run(watchId, id);
  }
}
