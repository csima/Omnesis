// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE_ALL, type Scope } from "@omnesis/types";
import { createDatabase } from "../../db.js";
import { createServer } from "../../server.js";
import { createIndexDatabase } from "../../indexer/db.js";
import { createDevice } from "../../data/repositories/DeviceRepository.js";
import { createToken } from "../../data/repositories/TokenRepository.js";
import type Database from "better-sqlite3";

type Db = Database.Database;

const SOURCE = "gmail:alice@example.com";

let db: Db;
let indexDb: Db;
let app: ReturnType<typeof createServer>;
let dbPath: string;
let indexDbPath: string;
let adminToken: string;
let readToken: string;

function cleanupDb(path: string) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (existsSync(path + suffix)) unlinkSync(path + suffix);
  }
}

function req(path: string, init: RequestInit = {}, token = readToken) {
  return app.request(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...init.headers,
    },
  });
}

async function seedDoc(doc: {
  externalId: string;
  title: string;
  content: string;
  sourceCreatedAt: string;
  updatedAt?: string;
  metadata: Record<string, unknown>;
  sourceUrl?: string;
}): Promise<string> {
  const res = await req(
    "/documents",
    {
      method: "POST",
      body: JSON.stringify({
        documents: [
          {
            providerId: "google",
            sourceId: SOURCE,
            externalId: doc.externalId,
            title: doc.title,
            content: doc.content,
            contentHash: `hash-${doc.externalId}`,
            metadata: doc.metadata,
            sourceCreatedAt: doc.sourceCreatedAt,
            sourceUpdatedAt: doc.sourceCreatedAt,
            sourceUrl: doc.sourceUrl,
          },
        ],
      }),
    },
    adminToken,
  );
  expect(res.status).toBe(200);
  const row = db
    .prepare<[string, string], { id: string }>(
      "SELECT id FROM documents WHERE source_id = ? AND external_id = ?",
    )
    .get(SOURCE, doc.externalId)!;
  if (doc.updatedAt) {
    db.prepare("UPDATE documents SET updated_at = ? WHERE id = ?").run(doc.updatedAt, row.id);
  }
  return row.id;
}

function seedSyncState(lastSyncedAt: string | null, lastError: string | null = null): void {
  db.prepare(
    `INSERT INTO sync_state (source_id, device_id, last_synced_at, last_error)
     VALUES (?, '', ?, ?)
     ON CONFLICT(source_id, device_id) DO UPDATE SET last_synced_at = excluded.last_synced_at, last_error = excluded.last_error`,
  ).run(SOURCE, lastSyncedAt, lastError);
}

beforeEach(() => {
  const id = randomUUID().slice(0, 8);
  dbPath = `/tmp/omnesis-mail-route-${id}.db`;
  indexDbPath = `/tmp/omnesis-mail-route-idx-${id}.db`;
  db = createDatabase(dbPath);
  indexDb = createIndexDatabase(indexDbPath);

  const dev = createDevice(db, { name: `test-${id}`, kind: "cli" });
  adminToken = createToken(db, dev.id, [SCOPE_ADMIN, SCOPE_READ, SCOPE_WRITE_ALL] as Scope[]).token;
  readToken = createToken(db, dev.id, [SCOPE_READ] as Scope[]).token;
  app = createServer(db, dbPath, { indexDb });
});

afterEach(() => {
  db.close();
  indexDb.close();
  cleanupDb(dbPath);
  cleanupDb(indexDbPath);
});

describe("GET /v1/mail routes", () => {
  test("requires read scope and rejects unauthenticated requests", async () => {
    const unauth = await app.request(
      `/v1/mail?source=${encodeURIComponent(SOURCE)}&mode=freshness`,
    );
    expect(unauth.status).toBe(401);

    seedSyncState(new Date().toISOString(), null);
    const authed = await req(`/v1/mail?source=${encodeURIComponent(SOURCE)}&mode=freshness`);
    expect(authed.status).toBe(200);
    const body = (await authed.json()) as { freshness: { healthy: boolean } };
    expect(body.freshness.healthy).toBe(true);
  });

  test("serves inbox, sent, drafts, changed, label, thread, message, and draft routes with lossless PR39 metadata", async () => {
    const nowIso = new Date().toISOString();
    seedSyncState(nowIso, null);

    await seedDoc({
      externalId: "199a000000000001",
      title: "Q4 Planning",
      content: "Subject: Q4 Planning\n\nCan we meet Tuesday afternoon?",
      sourceCreatedAt: "2026-11-28T10:00:00.000Z",
      updatedAt: "2026-11-28T10:05:00.000Z",
      metadata: {
        documentType: "email",
        author: "Bob <bob@example.com>",
        tags: ["INBOX", "UNREAD"],
        extra: {
          threadId: "199a000000000001",
          messageId: "<msg-1@example.com>",
          direction: "received",
          unread: true,
          archived: false,
          starred: true,
          fromAddress: "bob@example.com",
          toAddresses: ["alice@example.com"],
          ccAddresses: ["carol@example.com"],
          bccAddresses: [],
          replyTo: "reply-bob@example.com",
          gmailLabels: ["INBOX", "UNREAD", "STARRED", "Label_42"],
          rawHeaders: [
            "From: Bob <bob@example.com>",
            "To: alice@example.com",
            "Cc: carol@example.com",
            "Subject: Q4 Planning",
            "List-Unsubscribe: <mailto:unsub@example.com>",
            "Auto-Submitted: auto-generated",
            "X-Autoreply: yes",
          ],
        },
      },
      sourceUrl: "https://mail.google.com/mail/u/0/#all/199a000000000001",
    });

    await seedDoc({
      externalId: "199a000000000002",
      title: "Re: Q4 Planning",
      content: "Subject: Re: Q4 Planning\n\nTuesday at 2pm works.",
      sourceCreatedAt: "2026-11-28T11:00:00.000Z",
      updatedAt: "2026-11-28T12:00:00.000Z",
      metadata: {
        documentType: "email",
        author: "Alice <alice@example.com>",
        tags: ["SENT"],
        extra: {
          threadId: "199a000000000001",
          messageId: "<msg-2@example.com>",
          inReplyTo: "<msg-1@example.com>",
          references: ["<msg-1@example.com>"],
          direction: "sent",
          unread: false,
          archived: true,
          starred: false,
          fromAddress: "alice@example.com",
          toAddresses: ["bob@example.com"],
          ccAddresses: ["carol@example.com"],
          bccAddresses: ["audit@example.com"],
          gmailLabels: ["SENT"],
          xChiefOperationId: "op_chief_12345",
        },
      },
    });

    await seedDoc({
      externalId: "gmail-draft:r-987654321",
      title: "Re: Q4 Planning",
      content: "Subject: Re: Q4 Planning\n\nFollow-up notes draft.",
      sourceCreatedAt: "2026-11-28T12:30:00.000Z",
      updatedAt: "2026-11-28T12:31:00.000Z",
      metadata: {
        documentType: "email",
        tags: ["DRAFT"],
        extra: {
          isDraft: true,
          draftId: "r-987654321",
          draftMessageId: "199a000000000099",
          threadId: "199a000000000001",
          direction: "sent",
          unread: false,
          archived: true,
          starred: false,
          fromAddress: "alice@example.com",
          toAddresses: ["bob@example.com"],
          ccAddresses: [],
          bccAddresses: [],
          gmailLabels: ["DRAFT"],
          xChiefOperationId: "op_draft_777",
        },
      },
    });

    await seedDoc({
      externalId: "199a000000000001:att:0",
      title: "agenda.pdf",
      content: "PDF text",
      sourceCreatedAt: "2026-11-28T10:00:00.000Z",
      updatedAt: "2026-11-28T10:05:00.000Z",
      metadata: {
        documentType: "attachment",
        extra: { threadId: "199a000000000001" },
      },
    });

    const inboxRes = await req(`/v1/mail?source=${encodeURIComponent(SOURCE)}&mode=inbox`);
    expect(inboxRes.status).toBe(200);
    const inbox = (await inboxRes.json()) as {
      freshness: { healthy: boolean };
      paging: { complete: boolean; returned: number };
      items: Array<Record<string, unknown>>;
    };
    expect(inbox.freshness.healthy).toBe(true);
    expect(inbox.paging.complete).toBe(true);
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({
      externalId: "199a000000000001",
      gmailId: "199a000000000001",
      isDraft: false,
      direction: "received",
      unread: true,
      archived: false,
      starred: true,
      from: "bob@example.com",
      to: ["alice@example.com"],
      cc: ["carol@example.com"],
      replyTo: "reply-bob@example.com",
      labels: ["INBOX", "UNREAD", "STARRED", "Label_42"],
      hasPr31Metadata: true,
      headersComplete: true,
      listUnsubscribe: "<mailto:unsub@example.com>",
      autoSubmitted: "auto-generated",
      xAutoreply: "yes",
      fieldsFrom: { addresses: "extra", labels: "extra", flags: "omnesis" },
    });
    expect(
      (inbox.items[0]?.headers as Array<{ name: string; value: string }>).some(
        (h) => h.name === "List-Unsubscribe" && h.value === "<mailto:unsub@example.com>",
      ),
    ).toBe(true);
    expect(inbox.items[0]?.body).toBeUndefined();

    const sentRes = await req(
      `/v1/mail?source=${encodeURIComponent(SOURCE)}&mode=sent&includeBody=1`,
    );
    expect(sentRes.status).toBe(200);
    const sent = (await sentRes.json()) as { items: Array<Record<string, unknown>> };
    expect(sent.items).toHaveLength(1);
    expect(sent.items[0]).toMatchObject({
      externalId: "199a000000000002",
      xChiefOperationId: "op_chief_12345",
      headersComplete: false,
      to: ["bob@example.com"],
      cc: ["carol@example.com"],
      bcc: ["audit@example.com"],
    });
    expect(String(sent.items[0]?.body)).toContain("Tuesday at 2pm works.");

    const draftsRes = await req(`/v1/mail?source=${encodeURIComponent(SOURCE)}&mode=drafts`);
    expect(draftsRes.status).toBe(200);
    const drafts = (await draftsRes.json()) as { items: Array<Record<string, unknown>> };
    expect(drafts.items).toHaveLength(1);
    expect(drafts.items[0]).toMatchObject({
      externalId: "gmail-draft:r-987654321",
      draftId: "r-987654321",
      gmailId: "199a000000000099",
      isDraft: true,
      xChiefOperationId: "op_draft_777",
    });

    const draftByIdRes = await req(
      `/v1/mail/draft/r-987654321?source=${encodeURIComponent(SOURCE)}`,
    );
    expect(draftByIdRes.status).toBe(200);
    const draftById = (await draftByIdRes.json()) as { item: Record<string, unknown> };
    expect(draftById.item.draftId).toBe("r-987654321");
    expect(String(draftById.item.body)).toContain("Follow-up notes draft.");

    const labelRes = await req(
      `/v1/mail?source=${encodeURIComponent(SOURCE)}&mode=label&labelId=Label_42`,
    );
    expect(labelRes.status).toBe(200);
    const labeled = (await labelRes.json()) as { items: Array<Record<string, unknown>> };
    expect(labeled.items.map((x) => x.externalId)).toEqual(["199a000000000001"]);

    const changedRes = await req(
      `/v1/mail?source=${encodeURIComponent(SOURCE)}&mode=changed&updatedSince=2026-11-28T11:30:00.000Z`,
    );
    expect(changedRes.status).toBe(200);
    const changed = (await changedRes.json()) as { items: Array<Record<string, unknown>> };
    expect(changed.items.map((x) => x.externalId)).toEqual([
      "gmail-draft:r-987654321",
      "199a000000000002",
    ]);

    const threadRes = await req(
      `/v1/mail/thread/199a000000000001?source=${encodeURIComponent(SOURCE)}`,
    );
    expect(threadRes.status).toBe(200);
    const thread = (await threadRes.json()) as { items: Array<Record<string, unknown>> };
    expect(thread.items.map((x) => x.externalId)).toEqual([
      "199a000000000001",
      "199a000000000002",
      "gmail-draft:r-987654321",
    ]);

    const msgRes = await req(
      `/v1/mail/message/199a000000000002?source=${encodeURIComponent(SOURCE)}`,
    );
    expect(msgRes.status).toBe(200);
    const msg = (await msgRes.json()) as { item: Record<string, unknown> };
    expect(msg.item.threadId).toBe("199a000000000001");
  });

  test("reads the operation id from rawHeaders, and from the old field on mail not yet re-synced", async () => {
    seedSyncState(new Date().toISOString(), null);
    const base = {
      documentType: "email",
      tags: ["SENT"],
    };
    const extra = {
      threadId: "199c000000000001",
      direction: "sent",
      unread: false,
      archived: true,
      starred: false,
      fromAddress: "alice@example.com",
      toAddresses: ["bob@example.com"],
      ccAddresses: [],
      bccAddresses: [],
      gmailLabels: ["SENT"],
    };
    await seedDoc({
      externalId: "199c000000000001",
      title: "Budget review",
      content: "Subject: Budget review\n\nNumbers attached.",
      sourceCreatedAt: "2026-11-29T09:00:00.000Z",
      metadata: {
        ...base,
        extra: {
          ...extra,
          rawHeaders: [
            "From: Alice <alice@example.com>",
            "To: bob@example.com",
            "Subject: Budget review",
            "x-chief-operation-id:  op_raw_001 ",
          ],
        },
      },
    });
    await seedDoc({
      externalId: "199c000000000002",
      title: "Re: Budget review",
      content: "Subject: Re: Budget review\n\nOne correction.",
      sourceCreatedAt: "2026-11-29T10:00:00.000Z",
      metadata: {
        ...base,
        extra: {
          ...extra,
          xChiefOperationId: "op_old_field",
          rawHeaders: ["From: Alice <alice@example.com>", "X-Chief-Operation-Id: op_raw_002"],
        },
      },
    });
    await seedDoc({
      externalId: "199c000000000003",
      title: "Re: Budget review",
      content: "Subject: Re: Budget review\n\nThanks.",
      sourceCreatedAt: "2026-11-29T11:00:00.000Z",
      metadata: { ...base, extra: { ...extra, xChiefOperationId: "op_old_only" } },
    });
    await seedDoc({
      externalId: "199c000000000004",
      title: "Re: Budget review",
      content: "Subject: Re: Budget review\n\nNoted.",
      sourceCreatedAt: "2026-11-29T12:00:00.000Z",
      metadata: {
        ...base,
        extra: { ...extra, rawHeaders: ["From: Alice <alice@example.com>"] },
      },
    });

    const res = await req(`/v1/mail/thread/199c000000000001?source=${encodeURIComponent(SOURCE)}`);
    expect(res.status).toBe(200);
    const { items } = (await res.json()) as {
      items: Array<{
        xChiefOperationId: string | null;
        headersComplete: boolean;
        headers: Array<{ name: string; value: string }>;
      }>;
    };
    expect(items.map((item) => item.xChiefOperationId)).toEqual([
      "op_raw_001",
      "op_raw_002",
      "op_old_only",
      null,
    ]);
    expect(items.map((item) => item.headersComplete)).toEqual([true, true, false, true]);
    expect(items[0]!.headers).toContainEqual({
      name: "x-chief-operation-id",
      value: "op_raw_001",
    });
    expect(items[2]!.headers).toContainEqual({
      name: "X-Chief-Operation-Id",
      value: "op_old_only",
    });
  });

  test("paginates with opaque keyset cursors and reports staleness accurately", async () => {
    seedSyncState("2026-11-28T00:00:00.000Z", "rate limited");

    await seedDoc({
      externalId: "199b000000000001",
      title: "First",
      content: "Body 1",
      sourceCreatedAt: "2026-11-28T08:00:00.000Z",
      metadata: {
        documentType: "email",
        extra: { direction: "received", unread: false, archived: false, starred: false },
      },
    });
    await seedDoc({
      externalId: "199b000000000002",
      title: "Second",
      content: "Body 2",
      sourceCreatedAt: "2026-11-28T09:00:00.000Z",
      metadata: {
        documentType: "email",
        extra: { direction: "received", unread: false, archived: false, starred: false },
      },
    });
    await seedDoc({
      externalId: "199b000000000003",
      title: "Third",
      content: "Body 3",
      sourceCreatedAt: "2026-11-28T10:00:00.000Z",
      metadata: {
        documentType: "email",
        extra: { direction: "received", unread: false, archived: false, starred: false },
      },
    });

    const p1 = (await (
      await req(`/v1/mail?source=${encodeURIComponent(SOURCE)}&mode=recent&limit=2`)
    ).json()) as {
      freshness: { healthy: boolean; lastError: string | null };
      paging: { hasMore: boolean; complete: boolean; nextCursor: string | null };
      items: Array<{ externalId: string }>;
    };
    expect(p1.freshness.healthy).toBe(false);
    expect(p1.freshness.lastError).toBe("rate limited");
    expect(p1.items.map((x) => x.externalId)).toEqual(["199b000000000003", "199b000000000002"]);
    expect(p1.paging.hasMore).toBe(true);
    expect(p1.paging.complete).toBe(false);
    expect(p1.paging.nextCursor).toBeTruthy();

    const p2 = (await (
      await req(
        `/v1/mail?source=${encodeURIComponent(SOURCE)}&mode=recent&limit=2&cursor=${encodeURIComponent(p1.paging.nextCursor!)}`,
      )
    ).json()) as {
      paging: { hasMore: boolean; complete: boolean; nextCursor: string | null };
      items: Array<{ externalId: string }>;
    };
    expect(p2.items.map((x) => x.externalId)).toEqual(["199b000000000001"]);
    expect(p2.paging.hasMore).toBe(false);
    expect(p2.paging.complete).toBe(true);
    expect(p2.paging.nextCursor).toBeNull();
  });

  test("all SQL queries use indexes with zero full-table scans and zero temp B-tree sorts", () => {
    const queries: Array<{ name: string; sql: string; params: unknown[]; expectedIndex: string }> =
      [
        {
          name: "recent/inbox/sent batch",
          sql: "EXPLAIN QUERY PLAN SELECT id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url FROM documents WHERE source_id = ? AND source_created_at >= ? ORDER BY source_created_at DESC, id DESC LIMIT ?",
          params: [SOURCE, "2026-11-01T00:00:00.000Z", 100],
          expectedIndex: "idx_documents_source_created_revision",
        },
        {
          name: "changed batch",
          sql: "EXPLAIN QUERY PLAN SELECT rowid, id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url FROM documents WHERE source_id = ? AND updated_at >= ? ORDER BY updated_at DESC, rowid DESC LIMIT ?",
          params: [SOURCE, "2026-11-28T00:00:00.000Z", 100],
          expectedIndex: "idx_documents_source_id_updated_at",
        },
        {
          name: "drafts range",
          sql: "EXPLAIN QUERY PLAN SELECT id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url FROM documents WHERE source_id = ? AND external_id >= 'gmail-draft:' AND external_id < 'gmail-draft;' ORDER BY external_id ASC LIMIT ?",
          params: [SOURCE, 100],
          expectedIndex: "idx_documents_source_external_id",
        },
        {
          name: "thread lookup",
          sql: "EXPLAIN QUERY PLAN SELECT id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url FROM documents WHERE source_id = ? AND json_extract(metadata, '$.extra.threadId') = ?",
          params: [SOURCE, "199a000000000001"],
          expectedIndex: "idx_documents_thread_id",
        },
        {
          name: "message lookup",
          sql: "EXPLAIN QUERY PLAN SELECT id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url FROM documents WHERE source_id = ? AND external_id = ? LIMIT 1",
          params: [SOURCE, "199a000000000001"],
          expectedIndex: "idx_documents_source_external_id",
        },
      ];

    for (const q of queries) {
      const plan = db
        .prepare<unknown[], { detail: string }>(q.sql)
        .all(...q.params)
        .map((r) => r.detail)
        .join(" | ");
      expect(plan, q.name).toContain(q.expectedIndex);
      expect(plan, q.name).not.toMatch(/\bSCAN\b/);
      expect(plan, q.name).not.toContain("TEMP B-TREE");
    }
  });
});
