// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { trySourceId, type DeviceId, type SourceId } from "@omnesis/types";
import { documentsMetadataCodec } from "../../data/json-columns.js";
import { getSyncState } from "../../data/repositories/SyncStateRepository.js";
import {
  BadGatewayError,
  BadRequestError,
  GatewayTimeoutError,
  HttpError,
  NotFoundError,
  ServiceUnavailableError,
} from "../errors.js";
import { decodePageCursor, encodePageCursor } from "../pagination-cursor.js";
import { scope } from "../scope.js";
import type Database from "better-sqlite3";
import type { RouteApp } from "./types.js";
import type { DeviceWsServer } from "../../ws.js";

type Db = Database.Database;

export interface MailRoutesDeps {
  db: Db;
  /**
   * Reaches the device hosting a source for an on-demand original-message
   * read. Absent (no WS server) means receipts are unavailable.
   */
  originalMessages?: {
    deviceForSource(sourceId: SourceId): DeviceId | null | undefined;
    sendCommand: DeviceWsServer["sendCommand"];
  };
}

/** Version of the `/v1/mail/message/:id/receipt` body. */
export const MAIL_RECEIPT_VERSION = 1;
/** How long the gateway waits for the source's device to answer a receipt read. */
export const ORIGINAL_MESSAGE_TIMEOUT_MS = 30_000;

/**
 * Map a failed receipt dispatch to a fixed answer. The device's error text is
 * never echoed: it is the provider's business, not the caller's.
 */
function originalReadFailure(err: unknown): HttpError {
  const text = err instanceof Error ? err.message : "";
  if (/ not connected/.test(text)) {
    return new ServiceUnavailableError("The device hosting this source is not connected");
  }
  if (/^command source\.mail\.original .* timed out/.test(text)) {
    return new GatewayTimeoutError("The source did not answer in time");
  }
  if (/does not support original message reads$/.test(text)) {
    return new HttpError(422, "UNSUPPORTED", "This source cannot read original messages");
  }
  return new BadGatewayError("The source could not read the original message");
}

type MailMode =
  "inbox" | "sent" | "drafts" | "changed" | "recent" | "thread" | "label" | "freshness";

const VALID_MODES = new Set<MailMode>([
  "inbox",
  "sent",
  "drafts",
  "changed",
  "recent",
  "thread",
  "label",
  "freshness",
]);

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const DEFAULT_MAX_SCAN = 5000;
const MAX_MAX_SCAN = 25000;
const DEFAULT_MAX_LAG_SEC = 900;
const BATCH_SIZE = 250;
const SNIPPET_MAX = 240;

interface RawDocRow {
  rowid?: number;
  id: string;
  source_id: string;
  external_id: string;
  title: string;
  metadata: string;
  source_created_at: string;
  source_updated_at: string;
  updated_at: string;
  source_url: string | null;
}

interface MailCursor {
  sortAt: string;
  id: string;
  rowid?: number;
}

interface MailFreshness {
  lastSyncedAt: string | null;
  lagSec: number | null;
  lastDocumentAt: string | null;
  lastError: string | null;
  healthy: boolean;
}

interface MailItem {
  id: string;
  externalId: string;
  gmailId: string | null;
  draftId: string | null;
  isDraft: boolean;
  threadId: string | null;
  direction: "sent" | "received" | null;
  unread: boolean | null;
  archived: boolean | null;
  starred: boolean | null;
  labels: string[];
  from: string | null;
  fromHeader: string | null;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string | null;
  subject: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  xChiefOperationId: string | null;
  listUnsubscribe: string | null;
  listId: string | null;
  autoSubmitted: string | null;
  precedence: string | null;
  xAutoreply: string | null;
  xAutorespond: string | null;
  headersComplete: boolean;
  headers: Array<{ name: string; value: string }>;
  sourceCreatedAt: string;
  updatedAt: string;
  internalDateMs: number | null;
  link: string | null;
  snippet: string;
  body?: string;
  hasPr31Metadata: boolean;
  fieldsFrom: {
    addresses: "extra" | "people" | "none";
    labels: "extra" | "tags" | "none";
    flags: "omnesis" | "none";
  };
}

function parseBoolParam(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === "") return fallback;
  const v = raw.toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "no") return false;
  throw new BadRequestError(`Invalid boolean parameter: ${raw}`);
}

function parseIntParam(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new BadRequestError(`Invalid ${name}: expected integer in [${min}, ${max}]`);
  }
  return n;
}

function parseIsoParam(raw: string | undefined, name: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new BadRequestError(`Invalid ${name}: expected ISO-8601 timestamp`);
  }
  return new Date(ms).toISOString();
}

function requireSourceParam(raw: string | undefined): string {
  if (!raw) throw new BadRequestError("Missing required source parameter");
  const sourceId = trySourceId(raw);
  if (!sourceId) throw new BadRequestError("Invalid source parameter");
  return sourceId;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      out.push(entry.trim());
    }
  }
  return out;
}

function asBoolOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function extractBodyText(content: string): string {
  const trimmed = content.trim();
  if (!trimmed) return "";
  const sep = trimmed.indexOf("\n\n");
  if (sep > 0 && /^(Subject:|From:|To:|Date:|# )/i.test(trimmed.slice(0, sep))) {
    const rest = trimmed.slice(sep + 2).trim();
    if (rest.length > 0) return rest;
  }
  return trimmed;
}

function makeSnippet(content: string | undefined, fallbackTitle: string): string {
  if (!content) return fallbackTitle.slice(0, SNIPPET_MAX);
  const body = extractBodyText(content).replace(/\s+/g, " ").trim();
  return (body || fallbackTitle).slice(0, SNIPPET_MAX);
}

function isAttachmentRow(row: RawDocRow, meta: Record<string, unknown>): boolean {
  if (meta.documentType === "attachment") return true;
  return row.external_id.includes(":att:");
}

function buildFallbackHeaders(fields: {
  fromHeader: string | null;
  from: string | null;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string | null;
  subject: string;
  sourceCreatedAt: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  xChiefOperationId: string | null;
  listUnsubscribe: string | null;
  listId: string | null;
  autoSubmitted: string | null;
  precedence: string | null;
  xAutoreply: string | null;
  xAutorespond: string | null;
}): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  const push = (name: string, value: string | null) => {
    if (value && value.trim().length > 0) out.push({ name, value: value.trim() });
  };
  push("From", fields.fromHeader ?? fields.from);
  if (fields.to.length > 0) push("To", fields.to.join(", "));
  if (fields.cc.length > 0) push("Cc", fields.cc.join(", "));
  if (fields.bcc.length > 0) push("Bcc", fields.bcc.join(", "));
  push("Reply-To", fields.replyTo);
  push("Subject", fields.subject || null);
  const ms = Date.parse(fields.sourceCreatedAt);
  if (Number.isFinite(ms)) push("Date", new Date(ms).toUTCString());
  push("Message-ID", fields.messageId);
  push("In-Reply-To", fields.inReplyTo);
  if (fields.references.length > 0) push("References", fields.references.join(" "));
  push("X-Chief-Operation-Id", fields.xChiefOperationId);
  push("List-Unsubscribe", fields.listUnsubscribe);
  push("List-Id", fields.listId);
  push("Auto-Submitted", fields.autoSubmitted);
  push("Precedence", fields.precedence);
  push("X-Autoreply", fields.xAutoreply);
  push("X-Autorespond", fields.xAutorespond);
  return out;
}

function normalizeMailRow(
  row: RawDocRow,
  content: string | undefined,
  includeBody: boolean,
): MailItem {
  const meta = documentsMetadataCodec.parseWithFallback(row.metadata, { rowId: row.id }) as Record<
    string,
    unknown
  >;
  const extra =
    meta.extra && typeof meta.extra === "object" && !Array.isArray(meta.extra)
      ? (meta.extra as Record<string, unknown>)
      : {};
  const people = Array.isArray(meta.people) ? (meta.people as Array<Record<string, unknown>>) : [];
  const tags = asStringArray(meta.tags);

  const isDraftByExternal = row.external_id.startsWith("gmail-draft:");
  const isDraft = extra.isDraft === true || isDraftByExternal;
  const draftId =
    asString(extra.draftId) ??
    (isDraftByExternal ? row.external_id.slice("gmail-draft:".length) : null);
  const gmailId = isDraft
    ? (asString(extra.draftMessageId) ?? null)
    : row.external_id.includes(":")
      ? null
      : row.external_id;

  const extraLabels = asStringArray(extra.gmailLabels);
  const labels = extraLabels.length > 0 ? extraLabels : tags;
  const labelsSource: "extra" | "tags" | "none" =
    extraLabels.length > 0 ? "extra" : tags.length > 0 ? "tags" : "none";

  const extraFrom = asString(extra.fromAddress);
  const extraTo = asStringArray(extra.toAddresses);
  const extraCc = asStringArray(extra.ccAddresses);
  const extraBcc = asStringArray(extra.bccAddresses);
  const hasExtraAddresses =
    extraFrom !== null ||
    Array.isArray(extra.toAddresses) ||
    Array.isArray(extra.ccAddresses) ||
    Array.isArray(extra.bccAddresses);

  let from = extraFrom;
  let fromHeader = asString(meta.author) ?? extraFrom;
  let to = extraTo;
  let cc = extraCc;
  let bcc = extraBcc;
  let addressesSource: "extra" | "people" | "none" = hasExtraAddresses ? "extra" : "none";

  if (!hasExtraAddresses && people.length > 0) {
    addressesSource = "people";
    const recipients: string[] = [];
    for (const person of people) {
      const role = asString(person.role);
      const email = asString(person.email) ?? asString(person.name);
      if (!email) continue;
      if (role === "sender" || role === "from" || role === "author") {
        if (!from) from = email;
        if (!fromHeader) fromHeader = asString(person.name) ? `${person.name} <${email}>` : email;
      } else {
        recipients.push(email);
      }
    }
    to = recipients;
    cc = [];
    bcc = [];
  }

  const rawDir = extra.direction;
  const direction: "sent" | "received" | null =
    rawDir === "sent" || rawDir === "received" ? rawDir : null;
  const unread = asBoolOrNull(extra.unread);
  const archived = asBoolOrNull(extra.archived);
  const starred = asBoolOrNull(extra.starred);
  const hasPr31Metadata =
    direction !== null && unread !== null && archived !== null && starred !== null;

  const threadId = asString(extra.threadId);
  const messageId = asString(extra.messageId);
  const inReplyTo = asString(extra.inReplyTo);
  const references = asStringArray(extra.references);
  const replyTo = asString(extra.replyTo);
  const xChiefOperationId = asString(extra.xChiefOperationId);
  const rawHeadersList: Array<{ name: string; value: string }> = [];
  const rawByLower = new Map<string, string>();
  if (Array.isArray(extra.rawHeaders)) {
    for (const entry of extra.rawHeaders) {
      let name: string | null = null;
      let value: string | null = null;
      if (typeof entry === "string") {
        const sep = entry.indexOf(":");
        if (sep > 0) {
          name = asString(entry.slice(0, sep));
          value = asString(entry.slice(sep + 1));
        }
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        name = asString(rec.name);
        value = asString(rec.value);
      }
      if (name && value) {
        rawHeadersList.push({ name, value });
        const lower = name.toLowerCase();
        if (!rawByLower.has(lower)) rawByLower.set(lower, value);
      }
    }
  }
  const headersComplete = Array.isArray(extra.rawHeaders);
  const listUnsubscribe =
    asString(extra.listUnsubscribe) ?? rawByLower.get("list-unsubscribe") ?? null;
  const listId = asString(extra.listId) ?? rawByLower.get("list-id") ?? null;
  const autoSubmitted = asString(extra.autoSubmitted) ?? rawByLower.get("auto-submitted") ?? null;
  const precedence = asString(extra.precedence) ?? rawByLower.get("precedence") ?? null;
  const xAutoreply = asString(extra.xAutoreply) ?? rawByLower.get("x-autoreply") ?? null;
  const xAutorespond = asString(extra.xAutorespond) ?? rawByLower.get("x-autorespond") ?? null;
  const headers: Array<{ name: string; value: string }> = headersComplete
    ? rawHeadersList
    : buildFallbackHeaders({
        fromHeader,
        from,
        to,
        cc,
        bcc,
        replyTo,
        subject: row.title || "",
        sourceCreatedAt: row.source_created_at,
        messageId,
        inReplyTo,
        references,
        xChiefOperationId,
        listUnsubscribe,
        listId,
        autoSubmitted,
        precedence,
        xAutoreply,
        xAutorespond,
      });

  const createdMs = Date.parse(row.source_created_at);
  const internalDateMs = Number.isFinite(createdMs) ? createdMs : null;

  const item: MailItem = {
    id: row.id,
    externalId: row.external_id,
    gmailId,
    draftId,
    isDraft,
    threadId,
    direction,
    unread,
    archived,
    starred,
    labels,
    from,
    fromHeader,
    to,
    cc,
    bcc,
    replyTo,
    subject: row.title || "",
    messageId,
    inReplyTo,
    references,
    xChiefOperationId,
    listUnsubscribe,
    listId,
    autoSubmitted,
    precedence,
    xAutoreply,
    xAutorespond,
    headersComplete,
    headers,
    sourceCreatedAt: row.source_created_at,
    updatedAt: row.updated_at,
    internalDateMs,
    link: row.source_url,
    snippet: asString(extra.snippet) ?? makeSnippet(content, row.title || ""),
    hasPr31Metadata,
    fieldsFrom: {
      addresses: addressesSource,
      labels: labelsSource,
      flags: hasPr31Metadata ? "omnesis" : "none",
    },
  };

  if (includeBody) {
    item.body = content ?? "";
  }
  return item;
}

function readFreshness(db: Db, sourceId: string, maxLagSec: number): MailFreshness {
  const state = getSyncState(db, sourceId);
  const lastSyncedAt = state?.last_synced_at ?? null;
  const lastError = state?.last_error ?? null;
  const latestRow = db
    .prepare<[string], { source_created_at: string }>(
      "SELECT source_created_at FROM documents WHERE source_id = ? ORDER BY source_created_at DESC LIMIT 1",
    )
    .get(sourceId);
  const lastDocumentAt = latestRow?.source_created_at ?? null;

  let lagSec: number | null = null;
  if (lastSyncedAt) {
    const syncedMs = Date.parse(lastSyncedAt);
    if (Number.isFinite(syncedMs)) {
      lagSec = Math.max(0, Math.round((Date.now() - syncedMs) / 1000));
    }
  }
  const healthy =
    lastError === null && lastSyncedAt !== null && lagSec !== null && lagSec <= maxLagSec;
  return { lastSyncedAt, lagSec, lastDocumentAt, lastError, healthy };
}

function fetchContentsById(db: Db, ids: string[]): Map<string, string> {
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare<string[], { id: string; content: string }>(
      `SELECT id, content FROM documents WHERE id IN (${placeholders})`,
    )
    .all(...ids);
  for (const row of rows) {
    map.set(row.id, row.content);
  }
  return map;
}

function matchesSearchQuery(item: MailItem, queryLower: string): boolean {
  if (!queryLower) return true;
  if (item.subject.toLowerCase().includes(queryLower)) return true;
  if (item.from && item.from.toLowerCase().includes(queryLower)) return true;
  if (item.fromHeader && item.fromHeader.toLowerCase().includes(queryLower)) return true;
  if (item.snippet.toLowerCase().includes(queryLower)) return true;
  for (const addr of item.to) {
    if (addr.toLowerCase().includes(queryLower)) return true;
  }
  for (const addr of item.cc) {
    if (addr.toLowerCase().includes(queryLower)) return true;
  }
  return false;
}

function matchesMode(item: MailItem, mode: MailMode, labelId: string | undefined): boolean {
  switch (mode) {
    case "inbox": {
      if (item.isDraft || item.labels.includes("DRAFT")) return false;
      if (item.fieldsFrom.labels === "extra") {
        return item.labels.includes("INBOX");
      }
      if (item.archived !== null) return !item.archived;
      return item.labels.includes("INBOX");
    }
    case "sent": {
      if (item.isDraft || item.labels.includes("DRAFT")) return false;
      if (item.direction !== null) return item.direction === "sent";
      return item.labels.includes("SENT");
    }
    case "drafts":
      return item.isDraft || item.labels.includes("DRAFT");
    case "label":
      return Boolean(labelId && item.labels.includes(labelId));
    case "changed":
    case "recent":
    case "thread":
    case "freshness":
      return true;
  }
}

function parseMailCursor(raw: string | undefined, scopeName: string): MailCursor | null {
  return decodePageCursor(raw, scopeName, (payload) => {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const candidate = payload as Record<string, unknown>;
    if (typeof candidate.sortAt !== "string" || typeof candidate.id !== "string") return null;
    const rowid =
      typeof candidate.rowid === "number" && Number.isInteger(candidate.rowid)
        ? candidate.rowid
        : undefined;
    return rowid !== undefined
      ? { sortAt: candidate.sortAt, id: candidate.id, rowid }
      : { sortAt: candidate.sortAt, id: candidate.id };
  });
}

function queryThreadRows(db: Db, sourceId: string, threadId: string): RawDocRow[] {
  const byThread = db
    .prepare<[string, string], RawDocRow>(
      `SELECT id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url
       FROM documents
       WHERE source_id = ? AND json_extract(metadata, '$.extra.threadId') = ?`,
    )
    .all(sourceId, threadId);
  if (byThread.length > 0) return byThread;
  const fallback = db
    .prepare<[string, string], RawDocRow>(
      `SELECT id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url
       FROM documents
       WHERE source_id = ? AND external_id = ?`,
    )
    .all(sourceId, threadId);
  return fallback;
}

export function mountMailRoutes(app: RouteApp, deps: MailRoutesDeps): void {
  const { db } = deps;

  app.get("/v1/mail/message/:id", scope.read(), (c) => {
    const sourceId = requireSourceParam(c.req.query("source"));
    const externalId = c.req.param("id");
    if (!externalId) throw new BadRequestError("Missing message id");
    const includeBody = parseBoolParam(c.req.query("includeBody"), true);
    const maxLagSec = parseIntParam(
      c.req.query("maxLagSec"),
      DEFAULT_MAX_LAG_SEC,
      60,
      86400,
      "maxLagSec",
    );

    const row = db
      .prepare<[string, string], RawDocRow>(
        `SELECT id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url
         FROM documents
         WHERE source_id = ? AND external_id = ?
         LIMIT 1`,
      )
      .get(sourceId, externalId);
    if (!row) throw new NotFoundError(`Mail message not found: ${externalId}`);

    const contents = fetchContentsById(db, [row.id]);
    const item = normalizeMailRow(row, contents.get(row.id), includeBody);
    return c.json({
      source: sourceId,
      generatedAt: new Date().toISOString(),
      freshness: readFreshness(db, sourceId, maxLagSec),
      item,
    });
  });

  // Original message receipt: the provider's own record of a message this
  // source indexed, read now through the source's device. Every check that
  // can fail without the provider runs before anything is dispatched, and no
  // failure falls back to the indexed rendering.
  app.get("/v1/mail/message/:id/receipt", scope.read(), async (c) => {
    const sourceId = requireSourceParam(c.req.query("source"));
    const externalId = c.req.param("id");
    if (!externalId) throw new BadRequestError("Missing message id");
    if (externalId.length > 1024) throw new BadRequestError("Invalid message id");

    const row = db
      .prepare<[string, string], { id: string; metadata: string }>(
        `SELECT id, metadata FROM documents WHERE source_id = ? AND external_id = ? LIMIT 1`,
      )
      .get(sourceId, externalId);
    if (!row) throw new NotFoundError(`Mail message not found: ${externalId}`);
    const meta = documentsMetadataCodec.parseWithFallback(row.metadata, { rowId: row.id }) as
      Record<string, unknown> | null | undefined;
    if (meta?.documentType !== "email") {
      throw new NotFoundError(`Mail message not found: ${externalId}`);
    }

    const reach = deps.originalMessages;
    if (!reach) throw new ServiceUnavailableError("Original message reads are unavailable");
    const deviceId = reach.deviceForSource(sourceId as SourceId);
    if (!deviceId) throw new ServiceUnavailableError("No device hosts this source");

    let answer;
    try {
      answer = await reach.sendCommand(
        deviceId,
        "source.mail.original",
        { sourceId, externalId },
        ORIGINAL_MESSAGE_TIMEOUT_MS,
      );
    } catch (err) {
      throw originalReadFailure(err);
    }
    if (answer.sourceId !== sourceId || answer.externalId !== externalId) {
      throw new BadGatewayError("The source answered for a different message");
    }
    if (answer.status === "gone") {
      throw new NotFoundError(`Original message no longer exists: ${externalId}`);
    }
    const message = answer.message as { id?: unknown } | null | undefined;
    if (!message || typeof message !== "object" || message.id !== externalId) {
      throw new BadGatewayError("The source answered for a different message");
    }
    return c.json({
      receiptVersion: MAIL_RECEIPT_VERSION,
      source: sourceId,
      externalId,
      fetchedAt: new Date().toISOString(),
      format: "full",
      message: answer.message,
    });
  });

  app.get("/v1/mail/draft/:draftId", scope.read(), (c) => {
    const sourceId = requireSourceParam(c.req.query("source"));
    const rawDraftId = c.req.param("draftId");
    if (!rawDraftId) throw new BadRequestError("Missing draft id");
    const externalId = rawDraftId.startsWith("gmail-draft:")
      ? rawDraftId
      : `gmail-draft:${rawDraftId}`;
    const includeBody = parseBoolParam(c.req.query("includeBody"), true);
    const maxLagSec = parseIntParam(
      c.req.query("maxLagSec"),
      DEFAULT_MAX_LAG_SEC,
      60,
      86400,
      "maxLagSec",
    );

    const row = db
      .prepare<[string, string], RawDocRow>(
        `SELECT id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url
         FROM documents
         WHERE source_id = ? AND external_id = ?
         LIMIT 1`,
      )
      .get(sourceId, externalId);
    if (!row) throw new NotFoundError(`Mail draft not found: ${rawDraftId}`);

    const contents = fetchContentsById(db, [row.id]);
    const item = normalizeMailRow(row, contents.get(row.id), includeBody);
    return c.json({
      source: sourceId,
      generatedAt: new Date().toISOString(),
      freshness: readFreshness(db, sourceId, maxLagSec),
      item,
    });
  });

  app.get("/v1/mail/thread/:threadId", scope.read(), (c) => {
    const sourceId = requireSourceParam(c.req.query("source"));
    const threadId = c.req.param("threadId");
    if (!threadId) throw new BadRequestError("Missing thread id");
    const includeBody = parseBoolParam(c.req.query("includeBody"), true);
    const includeAttachments = parseBoolParam(c.req.query("includeAttachments"), false);
    const maxLagSec = parseIntParam(
      c.req.query("maxLagSec"),
      DEFAULT_MAX_LAG_SEC,
      60,
      86400,
      "maxLagSec",
    );

    const rows = queryThreadRows(db, sourceId, threadId);
    const filtered: RawDocRow[] = [];
    for (const row of rows) {
      const meta = documentsMetadataCodec.parseWithFallback(row.metadata, {
        rowId: row.id,
      }) as Record<string, unknown>;
      if (!includeAttachments && isAttachmentRow(row, meta)) continue;
      filtered.push(row);
    }
    if (filtered.length === 0) throw new NotFoundError(`Mail thread not found: ${threadId}`);

    filtered.sort(
      (a, b) =>
        a.source_created_at.localeCompare(b.source_created_at) ||
        a.external_id.localeCompare(b.external_id),
    );
    const contents = fetchContentsById(
      db,
      filtered.map((r) => r.id),
    );
    const items = filtered.map((r) => normalizeMailRow(r, contents.get(r.id), includeBody));
    return c.json({
      source: sourceId,
      threadId,
      generatedAt: new Date().toISOString(),
      freshness: readFreshness(db, sourceId, maxLagSec),
      items,
    });
  });

  app.get("/v1/mail", scope.read(), (c) => {
    const sourceId = requireSourceParam(c.req.query("source"));
    const rawMode = (c.req.query("mode") || "recent") as MailMode;
    if (!VALID_MODES.has(rawMode)) {
      throw new BadRequestError(`Invalid mode: ${rawMode}`);
    }
    const mode = rawMode;
    const limit = parseIntParam(c.req.query("limit"), DEFAULT_LIMIT, 1, MAX_LIMIT, "limit");
    const maxScan = parseIntParam(
      c.req.query("maxScan"),
      DEFAULT_MAX_SCAN,
      1,
      MAX_MAX_SCAN,
      "maxScan",
    );
    const maxLagSec = parseIntParam(
      c.req.query("maxLagSec"),
      DEFAULT_MAX_LAG_SEC,
      60,
      86400,
      "maxLagSec",
    );
    const includeBody = parseBoolParam(c.req.query("includeBody"), false);
    const includeAttachments = parseBoolParam(c.req.query("includeAttachments"), false);
    const since = parseIsoParam(c.req.query("since"), "since");
    const updatedSince = parseIsoParam(c.req.query("updatedSince"), "updatedSince");
    const threadId = asString(c.req.query("threadId"));
    const labelId = asString(c.req.query("labelId"));
    const queryLower = (c.req.query("q") || "").trim().toLowerCase();
    const cursorScope = `mail:${mode}:${sourceId}`;
    const cursor = parseMailCursor(c.req.query("cursor"), cursorScope);

    const freshness = readFreshness(db, sourceId, maxLagSec);
    const generatedAt = new Date().toISOString();

    if (mode === "freshness") {
      return c.json({
        source: sourceId,
        mode,
        generatedAt,
        freshness,
        paging: {
          limit: 0,
          returned: 0,
          scanned: 0,
          hasMore: false,
          truncated: false,
          complete: true,
          nextCursor: null,
        },
        items: [],
      });
    }

    if (mode === "thread") {
      if (!threadId) throw new BadRequestError("mode=thread requires threadId parameter");
      const rows = queryThreadRows(db, sourceId, threadId);
      const kept: RawDocRow[] = [];
      for (const row of rows) {
        const meta = documentsMetadataCodec.parseWithFallback(row.metadata, {
          rowId: row.id,
        }) as Record<string, unknown>;
        if (!includeAttachments && isAttachmentRow(row, meta)) continue;
        kept.push(row);
      }
      kept.sort(
        (a, b) =>
          a.source_created_at.localeCompare(b.source_created_at) ||
          a.external_id.localeCompare(b.external_id),
      );
      const sliced = kept.slice(0, limit);
      const contents = fetchContentsById(
        db,
        sliced.map((r) => r.id),
      );
      const items = sliced
        .map((r) => normalizeMailRow(r, contents.get(r.id), includeBody))
        .filter((item) => matchesSearchQuery(item, queryLower));
      const hasMore = kept.length > limit;
      return c.json({
        source: sourceId,
        mode,
        generatedAt,
        freshness,
        paging: {
          limit,
          returned: items.length,
          scanned: rows.length,
          hasMore,
          truncated: false,
          complete: !hasMore,
          nextCursor: null,
        },
        items,
      });
    }

    if (mode === "label" && !labelId) {
      throw new BadRequestError("mode=label requires labelId parameter");
    }

    if (mode === "drafts") {
      const fetchLimit = limit + 1;
      const rows = cursor
        ? db
            .prepare<[string, string, number], RawDocRow>(
              `SELECT id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url
               FROM documents
               WHERE source_id = ? AND external_id > ? AND external_id < 'gmail-draft;'
               ORDER BY external_id ASC
               LIMIT ?`,
            )
            .all(sourceId, cursor.sortAt, fetchLimit)
        : db
            .prepare<[string, number], RawDocRow>(
              `SELECT id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url
               FROM documents
               WHERE source_id = ? AND external_id >= 'gmail-draft:' AND external_id < 'gmail-draft;'
               ORDER BY external_id ASC
               LIMIT ?`,
            )
            .all(sourceId, fetchLimit);

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const contents = fetchContentsById(
        db,
        pageRows.map((r) => r.id),
      );
      const items = pageRows
        .map((r) => normalizeMailRow(r, contents.get(r.id), includeBody))
        .filter((item) => matchesSearchQuery(item, queryLower));
      const last = pageRows.at(-1);
      const nextCursor =
        hasMore && last
          ? encodePageCursor<MailCursor>(cursorScope, { sortAt: last.external_id, id: last.id })
          : null;
      return c.json({
        source: sourceId,
        mode,
        generatedAt,
        freshness,
        paging: {
          limit,
          returned: items.length,
          scanned: rows.length,
          hasMore,
          truncated: false,
          complete: !hasMore,
          nextCursor,
        },
        items,
      });
    }

    const useUpdatedIndex = mode === "changed";
    const lowerBound = useUpdatedIndex
      ? (updatedSince ?? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
      : since;

    const matchedRows: RawDocRow[] = [];
    let scanned = 0;
    let hasMore = false;
    let truncated = false;
    let lastScannedRow: RawDocRow | null = null;
    let pageCursor: MailCursor | null = cursor;

    while (matchedRows.length < limit + 1 && scanned < maxScan) {
      const remainingScan = maxScan - scanned;
      const batchLimit = Math.min(BATCH_SIZE, remainingScan);
      const batch = fetchIndexedBatch(
        db,
        sourceId,
        useUpdatedIndex,
        lowerBound,
        pageCursor,
        batchLimit,
      );
      if (batch.length === 0) break;

      for (const row of batch) {
        scanned += 1;
        lastScannedRow = row;
        const meta = documentsMetadataCodec.parseWithFallback(row.metadata, {
          rowId: row.id,
        }) as Record<string, unknown>;
        if (!includeAttachments && isAttachmentRow(row, meta)) continue;
        const probe = normalizeMailRow(row, undefined, false);
        if (!matchesMode(probe, mode, labelId ?? undefined)) continue;
        if (queryLower && !matchesSearchQuery(probe, queryLower)) continue;
        matchedRows.push(row);
        if (matchedRows.length >= limit + 1) {
          hasMore = true;
          break;
        }
      }

      if (hasMore) break;
      if (batch.length < batchLimit) break;
      const tail = batch[batch.length - 1]!;
      pageCursor = {
        sortAt: useUpdatedIndex ? tail.updated_at : tail.source_created_at,
        id: tail.id,
        ...(tail.rowid !== undefined ? { rowid: tail.rowid } : {}),
      };
    }

    if (!hasMore && scanned >= maxScan && lastScannedRow) {
      const probeMore = fetchIndexedBatch(
        db,
        sourceId,
        useUpdatedIndex,
        lowerBound,
        {
          sortAt: useUpdatedIndex ? lastScannedRow.updated_at : lastScannedRow.source_created_at,
          id: lastScannedRow.id,
          ...(lastScannedRow.rowid !== undefined ? { rowid: lastScannedRow.rowid } : {}),
        },
        1,
      );
      if (probeMore.length > 0) {
        truncated = true;
        hasMore = true;
      }
    }

    const pageRows = matchedRows.slice(0, limit);
    const contents = fetchContentsById(
      db,
      pageRows.map((r) => r.id),
    );
    const items = pageRows.map((r) => normalizeMailRow(r, contents.get(r.id), includeBody));

    let nextCursor: string | null = null;
    if (hasMore) {
      const anchor = truncated ? lastScannedRow : pageRows.at(-1);
      if (anchor) {
        nextCursor = encodePageCursor<MailCursor>(cursorScope, {
          sortAt: useUpdatedIndex ? anchor.updated_at : anchor.source_created_at,
          id: anchor.id,
          ...(anchor.rowid !== undefined ? { rowid: anchor.rowid } : {}),
        });
      }
    }

    return c.json({
      source: sourceId,
      mode,
      generatedAt,
      freshness,
      paging: {
        limit,
        returned: items.length,
        scanned,
        hasMore,
        truncated,
        complete: !hasMore && !truncated,
        nextCursor,
      },
      items,
    });
  });
}

function fetchIndexedBatch(
  db: Db,
  sourceId: string,
  useUpdatedIndex: boolean,
  lowerBound: string | undefined,
  cursor: MailCursor | null,
  limit: number,
): RawDocRow[] {
  const col = useUpdatedIndex ? "updated_at" : "source_created_at";
  const clauses: string[] = ["source_id = ?"];
  const params: Array<string | number> = [sourceId];
  if (lowerBound) {
    clauses.push(`${col} >= ?`);
    params.push(lowerBound);
  }
  if (cursor) {
    if (useUpdatedIndex && cursor.rowid !== undefined) {
      clauses.push(`(updated_at < ? OR (updated_at = ? AND rowid < ?))`);
      params.push(cursor.sortAt, cursor.sortAt, cursor.rowid);
    } else if (useUpdatedIndex) {
      clauses.push(`updated_at < ?`);
      params.push(cursor.sortAt);
    } else {
      clauses.push(`(source_created_at < ? OR (source_created_at = ? AND id < ?))`);
      params.push(cursor.sortAt, cursor.sortAt, cursor.id);
    }
  }
  params.push(limit);
  const orderBy = useUpdatedIndex
    ? "updated_at DESC, rowid DESC"
    : "source_created_at DESC, id DESC";
  const sql = `SELECT rowid, id, source_id, external_id, title, metadata, source_created_at, source_updated_at, updated_at, source_url
    FROM documents
    WHERE ${clauses.join(" AND ")}
    ORDER BY ${orderBy}
    LIMIT ?`;
  return db.prepare<Array<string | number>, RawDocRow>(sql).all(...params);
}
