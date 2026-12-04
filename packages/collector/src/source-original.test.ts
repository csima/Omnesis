// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { describe, expect, test, vi } from "vitest";
import { makeCommand } from "@omnesis/core";
import { createSourceWsHandlers, ORIGINAL_MESSAGE_MAX_BYTES } from "./source-ws-handlers.js";
import { SourceManager } from "./source-manager.js";

const sourceId = "gmail:synthetic@example.com";
const externalId = "msg-synthetic-0001";
const command = () => makeCommand("source.mail.original", { sourceId, externalId });
const handlers = (readOriginalMessage: any) =>
  createSourceWsHandlers({
    sourceManager: { readOriginalMessage } as never,
    gateway: {} as never,
    emitEvent: () => {},
  });

describe("collector original message", () => {
  test("dispatches and echoes request ids without changing the message", async () => {
    const message = {
      id: externalId,
      payload: {
        headers: [{ name: "Reply-To", value: "reply@example.com" }],
        parts: [
          { body: { data: "synthetic-body" } },
          { body: { attachmentId: "synthetic-attachment" } },
        ],
      },
    };
    const read = vi.fn().mockResolvedValue({ status: "found", message });
    const result = await handlers(read).handle(command());
    expect(read).toHaveBeenCalledWith(sourceId, externalId);
    expect(result).toEqual({ sourceId, externalId, status: "found", message });
  });

  test("rejects oversized payload without exposing its contents", async () => {
    expect(ORIGINAL_MESSAGE_MAX_BYTES).toBe(25 * 1024 * 1024);
    const secret = "ya29.synthetic";
    const read = vi.fn().mockResolvedValue({
      status: "found",
      message: { data: secret + "x".repeat(ORIGINAL_MESSAGE_MAX_BYTES) },
    });
    const error = await (handlers(read).handle(command()) as Promise<never>).catch((e: Error) => e);
    expect(error.message).toMatch(/original message too large/i);
    expect(error.message).not.toContain(secret);
  });

  test("manager selects the running instance and rejects unsupported or missing sources", async () => {
    const read = vi.fn().mockResolvedValue({ status: "gone" });
    const getSourcesById = vi.fn().mockReturnValue([{ instance: { readOriginalMessage: read } }]);
    const manager = new SourceManager({ getSourcesById } as never, {} as never, {} as never, {
      definitions: [],
      descriptors: [],
    });
    await expect(manager.readOriginalMessage(sourceId, externalId)).resolves.toEqual({
      status: "gone",
    });
    expect(read).toHaveBeenCalledWith(externalId);
    getSourcesById.mockReturnValue([{ instance: {} }]);
    await expect(manager.readOriginalMessage(sourceId, externalId)).rejects.toThrow(
      `Source ${sourceId} does not support original message reads`,
    );
    getSourcesById.mockReturnValue([]);
    await expect(manager.readOriginalMessage(sourceId, externalId)).rejects.toThrow(
      `Source ${sourceId} is not running`,
    );
  });
});
