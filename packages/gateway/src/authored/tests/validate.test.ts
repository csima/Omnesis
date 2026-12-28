// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { describe, expect, it } from "vitest";
import { AUTHORED_LIMITS } from "../domain/types.js";
import {
  commandDigest,
  validateActor,
  validateCommand,
  validateQuery,
} from "../domain/validate.js";
import { create } from "./helpers.js";

const bad = (input: unknown) => () => validateCommand(input);

describe("validateCommand", () => {
  it("accepts a well-formed create", () => {
    expect(validateCommand(create()).op).toBe("create");
  });

  it.each([
    ["uppercase slug", { slug: "Bad" }],
    ["leading hyphen", { slug: "-bad" }],
    ["underscore", { namespace: "a_b" }],
    ["non-ASCII", { slug: "café" }],
    ["empty namespace", { namespace: "" }],
    ["81 char slug", { slug: "a".repeat(81) }],
    ["empty title", { title: "" }],
    ["201 char title", { title: "t".repeat(201) }],
    ["empty markdown", { markdown: "" }],
    ["oversized markdown", { markdown: "m".repeat(65537) }],
    ["bad request id", { requestId: "not-a-uuid" }],
    ["id on create", { id: "x" }],
    ["revision on create", { expectedRevision: 1 }],
    ["long reason", { reason: "r".repeat(501) }],
    ["non-string title", { title: 5 }],
  ])("rejects %s", (_name, patch) => {
    expect(bad({ ...create(), ...patch })).toThrow(/AUTHORED_INVALID/);
  });

  it("accepts the documented maxima", () => {
    expect(() =>
      validateCommand(
        create({
          slug: "a".repeat(80),
          title: "t".repeat(200),
          markdown: "m".repeat(AUTHORED_LIMITS.markdownMax),
        }),
      ),
    ).not.toThrow();
  });

  it("requires id and expectedRevision on updates, and the right fields per op", () => {
    const requestId = create().requestId;
    expect(bad({ op: "patch", requestId, expectedRevision: 1, title: "x" })).toThrow(/requires id/);
    expect(bad({ op: "patch", requestId, id: "p", title: "x" })).toThrow(/expectedRevision/);
    expect(bad({ op: "patch", requestId, id: "p", expectedRevision: 1 })).toThrow(
      /title or markdown/,
    );
    expect(bad({ op: "archive", requestId, id: "p", expectedRevision: 1, title: "x" })).toThrow(
      /takes no title/,
    );
    expect(bad({ op: "revert", requestId, id: "p", expectedRevision: 2 })).toThrow(
      /targetRevision/,
    );
    expect(
      bad({ op: "revert", requestId, id: "p", expectedRevision: 2, targetRevision: 2 }),
    ).toThrow(/older/);
    expect(bad({ op: "patch", requestId, id: "p", expectedRevision: 0, title: "x" })).toThrow(
      /positive integer/,
    );
    expect(bad({ op: "nope", requestId })).toThrow(/unknown op/);
    expect(bad(null)).toThrow(/object/);
  });

  it("digests every input field", () => {
    const base = {
      op: "patch" as const,
      requestId: create().requestId,
      id: "p",
      expectedRevision: 1,
      title: "a",
    };
    expect(commandDigest(base)).toBe(commandDigest({ ...base, requestId: create().requestId }));
    expect(commandDigest(base)).not.toBe(commandDigest({ ...base, title: "b" }));
    expect(commandDigest(base)).not.toBe(commandDigest({ ...base, reason: "why" }));
  });
});

describe("validateQuery and validateActor", () => {
  it("requires an id for get and history, none for list", () => {
    expect(() => validateQuery({ op: "get" })).toThrow(/requires id/);
    expect(() => validateQuery({ op: "history" })).toThrow(/requires id/);
    expect(() => validateQuery({ op: "list", id: "x" })).toThrow(/no id/);
    expect(validateQuery({ op: "list", namespace: "decisions" })).toEqual({
      op: "list",
      namespace: "decisions",
    });
    expect(() => validateQuery({ op: "list", namespace: "Bad" })).toThrow(/AUTHORED_INVALID/);
  });

  it("rejects malformed actors", () => {
    expect(() => validateActor({ id: "", owner: false, namespaces: [], write: false })).toThrow();
    expect(() => validateActor({ id: "a", owner: "yes", namespaces: [], write: false })).toThrow();
    expect(() => validateActor({ id: "a", owner: false, namespaces: [1], write: false })).toThrow();
  });
});
