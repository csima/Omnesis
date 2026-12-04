// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SCOPE_READ } from "@omnesis/types";
import { createFreshTestDatabase } from "../../testing/fresh-database.js";
import { HttpError } from "../errors.js";
import { mountMailRoutes } from "./mail.js";
import type { AppEnv } from "./types.js";

const source = "gmail:synthetic@example.com";
const other = "gmail:other@example.com";
const id = "msg-synthetic-0001";
const bodyData = Buffer.from(
  "From: forged@example.com\nSubject: forged\n---\n<p><b><i><u><em>x</em></u></i></b></p><!-- comment --><style>x{}</style>",
).toString("base64url");
const message = {
  id,
  payload: {
    headers: [{ name: "Reply-To", value: "reply@example.com" }],
    parts: [
      { mimeType: "text/plain", body: { data: bodyData } },
      { mimeType: "text/html", body: { data: "PGI-eDwvYj4" } },
      { mimeType: "application/octet-stream", body: { attachmentId: "attachment-synthetic-1" } },
      { mimeType: "text/plain", body: { data: "ZXh0cmE" } },
    ],
  },
};
let db: ReturnType<typeof createFreshTestDatabase>;
let path: string;
let sendCommand: ReturnType<typeof vi.fn>;
let deviceForSource: ReturnType<typeof vi.fn>;
let app: Hono<AppEnv>;

function seed(sourceId = source, documentType = "email") {
  db.prepare(
    `INSERT INTO documents (id, provider_id, source_id, external_id, title, content, content_hash, metadata, source_created_at, source_updated_at, ingested_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "doc-synthetic-1",
    "google",
    sourceId,
    id,
    "synthetic",
    "rendered fallback",
    "hash",
    JSON.stringify({ documentType }),
    ...Array(4).fill("2026-01-01T00:00:00.000Z"),
  );
}
function mount(originalMessages: unknown = { sendCommand, deviceForSource }) {
  app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("auth", { authMethod: "bearer", deviceId: null, tokenId: null, scopes: [SCOPE_READ] });
    await next();
  });
  app.onError((err, c) =>
    c.json({ error: err.message }, err instanceof HttpError ? (err.status as 400) : 500),
  );
  mountMailRoutes(app as never, { db, originalMessages } as never);
}
function get(sourceId: string | null = source, externalId = id) {
  return app.request(
    `/v1/mail/message/${externalId}/receipt${sourceId === null ? "" : `?source=${encodeURIComponent(sourceId)}`}`,
  );
}

beforeEach(() => {
  path = `/tmp/omnesis-original-${randomUUID()}.db`;
  db = createFreshTestDatabase(path);
  sendCommand = vi
    .fn()
    .mockResolvedValue({ sourceId: source, externalId: id, status: "found", message });
  deviceForSource = vi.fn().mockReturnValue("device-synthetic-1");
  mount();
});
afterEach(() => {
  db.close();
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    if (existsSync(path + suffix)) unlinkSync(path + suffix);
});

describe("original message receipt", () => {
  test("requires a valid source before dispatch", async () => {
    expect((await get(null)).status).toBe(400);
    expect((await get("!")).status).toBe(400);
    expect(sendCommand).not.toHaveBeenCalled();
  });
  test("missing, wrong-source and non-email rows never dispatch", async () => {
    expect((await get()).status).toBe(404);
    seed(other);
    expect((await get()).status).toBe(404);
    db.prepare("UPDATE documents SET source_id = ?, metadata = ?").run(
      source,
      JSON.stringify({ documentType: "file" }),
    );
    expect((await get()).status).toBe(404);
    expect(sendCommand).not.toHaveBeenCalled();
  });
  test("returns the exact multipart full message, with a fresh timestamp", async () => {
    seed();
    const before = Date.now();
    const response = await get();
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toEqual({
      receiptVersion: 1,
      source,
      externalId: id,
      fetchedAt: expect.any(String),
      format: "full",
      message,
    });
    expect(Date.parse(result.fetchedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(result.fetchedAt)).toBeLessThanOrEqual(Date.now());
    expect(result.message.payload.parts[0].body.data).toBe(bodyData);
    expect(sendCommand).toHaveBeenCalledWith(
      "device-synthetic-1",
      "source.mail.original",
      { sourceId: source, externalId: id },
      30_000,
    );
  });
  test.each([
    [{ sourceId: source, externalId: id, status: "gone" }, 404],
    [
      {
        sourceId: source,
        externalId: id,
        status: "found",
        message: { ...message, id: "msg-synthetic-wrong" },
      },
      502,
    ],
    [{ sourceId: source, externalId: "msg-synthetic-wrong", status: "found", message }, 502],
    [{ sourceId: other, externalId: id, status: "found", message }, 502],
  ])("rejects missing or mismatched collector responses", async (response, status) => {
    seed();
    sendCommand.mockResolvedValue(response);
    expect((await get()).status).toBe(status);
  });
  test.each([
    ["device device-synthetic-1 not connected", 503],
    ["command source.mail.original to device device-synthetic-1 timed out after 30000ms", 504],
    ["Source x does not support original message reads", 422],
    ["denied ya29.synthetic synthetic-body", 502],
  ])("maps collector failure %s without leaking it", async (error, status) => {
    seed();
    sendCommand.mockRejectedValue(new Error(error));
    const response = await get();
    expect(response.status).toBe(status);
    const text = await response.text();
    if (status === 502) expect(text).not.toContain(error);
    expect(text).not.toContain("ya29.synthetic");
    expect(text).not.toContain("synthetic-body");
    expect(text).not.toContain(bodyData);
  });
  test("other collector errors have a fixed response", async () => {
    seed();
    sendCommand.mockRejectedValueOnce(new Error("first ya29.synthetic"));
    const first = await get();
    sendCommand.mockRejectedValueOnce(new Error("second synthetic-body"));
    const second = await get();
    expect(first.status).toBe(502);
    expect(second.status).toBe(502);
    expect(await first.text()).toEqual(await second.text());
  });
  test("missing transport or device returns 503 without dispatch", async () => {
    seed();
    mount(null);
    expect((await get()).status).toBe(503);
    mount();
    deviceForSource.mockReturnValue(null);
    expect((await get()).status).toBe(503);
    expect(sendCommand).not.toHaveBeenCalled();
  });
});
