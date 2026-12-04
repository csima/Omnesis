import { describe, expect, test, vi } from "vitest";
import { createGmailSource, createMockGmail } from "./testing/mock-google.js";

const id = "msg-synthetic-0001";
const encoded = (s: string) => Buffer.from(s).toString("base64url");
const message = {
  id,
  payload: {
    mimeType: "multipart/mixed",
    headers: [{ name: "Reply-To", value: "reply@example.com" }],
    parts: [
      {
        mimeType: "text/plain",
        body: {
          data: encoded(
            "From: forged@example.com\nSubject: forged\n---\n<p><b><i><u><em>x</em></u></i></b></p><!-- note --><style>x{}</style>",
          ),
        },
      },
      { mimeType: "text/html", body: { data: encoded("<p>synthetic</p>") } },
      {
        mimeType: "application/octet-stream",
        body: { attachmentId: "attachment-synthetic-1", size: 20 },
      },
      { mimeType: "text/plain", body: { data: encoded("extra part") } },
    ],
  },
};

describe("original Gmail message", () => {
  test("returns the exact full multipart response without fetching attachments", async () => {
    const gmail = createMockGmail();
    gmail.users.messages.get.mockResolvedValue({ data: message });
    const source = createGmailSource(gmail);
    const request = vi.spyOn(source as any, "request");
    const result = await source.getOriginalMessage(id);
    expect(result).toEqual({ status: "found", message });
    expect(result.status === "found" && result.message).toBe(message);
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("messagesGetFull", expect.any(Function));
    expect(gmail.users.messages.get).toHaveBeenCalledOnce();
    expect(gmail.users.messages.get).toHaveBeenCalledWith({ userId: "me", id, format: "full" });
    expect(gmail.users.messages.attachments.get).not.toHaveBeenCalled();
  });

  test.each([403, 500])("propagates provider %i", async (code) => {
    const gmail = createMockGmail();
    const error = Object.assign(new Error("synthetic denied"), { code });
    gmail.users.messages.get.mockRejectedValue(error);
    await expect(createGmailSource(gmail).getOriginalMessage(id)).rejects.toBe(error);
  });

  test("maps provider 404 to gone", async () => {
    const gmail = createMockGmail();
    gmail.users.messages.get.mockRejectedValue(Object.assign(new Error("gone"), { code: 404 }));
    await expect(createGmailSource(gmail).getOriginalMessage(id)).resolves.toEqual({
      status: "gone",
    });
  });
});

test("Google factories expose original reads only for Gmail", async () => {
  const { default: provider } = await import("./index.js");
  const ctx = { auth: {}, accountId: "synthetic@example.com" } as never;
  const options = { accountId: "synthetic@example.com", sourceConfig: {} } as never;
  const gmail = await provider.sources.find((s) => s.id === "gmail")!.create(options, ctx);
  const calendar = await provider.sources
    .find((s) => s.id === "google-calendar")!
    .create(options, ctx);
  expect(calendar.readOriginalMessage).toBeUndefined();
  expect(typeof gmail.readOriginalMessage).toBe("function");
});
