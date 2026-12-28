// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { describe, expect, it } from "vitest";

import { authoredErrorCode, authoredErrorMessage } from "./errors.js";

/** An error as the writer worker's rejection revives it on the gateway thread. */
function fromWorker(name: string, message: string, code?: string): Error {
  const cause = new Error(message);
  cause.name = name;
  if (code !== undefined) Object.defineProperty(cause, "code", { value: code, enumerable: true });
  const wrapped = new Error(`Task writeAuthored failed`, { cause });
  wrapped.name = "TaskExecutionError";
  return wrapped;
}

describe("authored error codes", () => {
  it("reads a code from the error's code", () => {
    const error = Object.assign(new Error("stale"), { code: "AUTHORED_CONFLICT" });
    expect(authoredErrorCode(error)).toBe("AUTHORED_CONFLICT");
  });

  it("reads a code from the message", () => {
    expect(authoredErrorCode(new Error("AUTHORED_NOT_FOUND: no such page"))).toBe(
      "AUTHORED_NOT_FOUND",
    );
  });

  it("reads a code across the writer worker boundary, by code or message", () => {
    expect(
      authoredErrorCode(fromWorker("AuthoredError", "revision 3 is stale", "AUTHORED_CONFLICT")),
    ).toBe("AUTHORED_CONFLICT");
    expect(authoredErrorCode(fromWorker("Error", "AUTHORED_FORBIDDEN: read-only actor"))).toBe(
      "AUTHORED_FORBIDDEN",
    );
  });

  it("does not invent a code", () => {
    expect(authoredErrorCode(new Error("SQLITE_BUSY: database is locked"))).toBeNull();
    expect(authoredErrorCode(new Error("NOT_AUTHORED_INVALIDATED"))).toBeNull();
    expect(authoredErrorCode(Object.assign(new Error("x"), { code: "AUTHORED_OTHER" }))).toBeNull();
    expect(authoredErrorCode("AUTHORED_INVALID")).toBeNull();
  });

  it("keeps the store's sentence for the owner, without the code prefix", () => {
    expect(
      authoredErrorMessage(new Error("AUTHORED_INVALID: title is empty"), "AUTHORED_INVALID"),
    ).toBe("title is empty");
    expect(authoredErrorMessage(new Error("AUTHORED_NOT_FOUND"), "AUTHORED_NOT_FOUND")).toBe(
      "No such page.",
    );
  });
});
