import { describe, expect, test } from "vitest";
import { wsCommandSchemas } from "./ws-messages.js";

const sourceId = "gmail:synthetic@example.com";
const externalId = "msg-synthetic-0001";

describe("original message WS contract", () => {
  test("validates strict request and discriminated response", () => {
    const spec = wsCommandSchemas["source.mail.original"];
    expect(spec.request.safeParse({ sourceId, externalId }).success).toBe(true);
    for (const input of [
      { sourceId: "", externalId },
      { sourceId, externalId: "" },
      { sourceId, externalId: "x".repeat(1025) },
      { sourceId, externalId, extra: true },
    ]) {
      expect(spec.request.safeParse(input).success).toBe(false);
    }
    expect(
      spec.response.safeParse({
        sourceId,
        externalId,
        status: "found",
        message: { id: externalId },
      }).success,
    ).toBe(true);
    expect(spec.response.safeParse({ sourceId, externalId, status: "gone" }).success).toBe(true);
    expect(spec.response.safeParse({ sourceId, externalId, status: "found" }).success).toBe(false);
    expect(
      spec.response.safeParse({ sourceId, externalId, status: "gone", message: {} }).success,
    ).toBe(false);
    expect(
      spec.response.safeParse({ sourceId, externalId, status: "gone", extra: true }).success,
    ).toBe(false);
  });
});
