// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AUTHORED_LIMITS } from "../domain/types.js";
import {
  commandDigest,
  normalizePredicate,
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

describe("records and edges", () => {
  const requestId = create().requestId;
  const edge = { requestId, id: "p", expectedRevision: 1, toId: "q", predicate: "Works at" };

  it("keeps the digest of a command without new fields byte-identical", () => {
    const legacy = create({ reason: "why" });
    const before = createHash("sha256")
      .update(
        JSON.stringify([
          "create",
          null,
          legacy.namespace,
          legacy.slug,
          legacy.title,
          legacy.markdown,
          null,
          null,
          "why",
        ]),
      )
      .digest("hex");
    expect(commandDigest(validateCommand(legacy))).toBe(before);
    expect(commandDigest(create({ kind: "fact" }))).not.toBe(commandDigest(create()));
    expect(commandDigest(create({ metadata: { a: 1, b: 2 } }))).toBe(
      commandDigest(create({ metadata: { b: 2, a: 1 } })),
    );
  });

  it("digests every pre-05 command exactly as the pre-05 code did", () => {
    // Values printed by commandDigest at 4ff4dfec1, before typed records and edges.
    const pre05: Array<[Record<string, unknown>, string]> = [
      [
        {
          op: "create",
          namespace: "decisions",
          slug: "local-inference",
          title: "Use local inference",
          markdown: "Synthetic body.",
          reason: "owner wrote it",
        },
        "ccaecfafd00eab1e41f3b107b37fdabf1a3f6a1009f6c5b5c237136be9ea8bbe",
      ],
      [
        { op: "patch", id: "a", expectedRevision: 1, markdown: "Synthetic body, edited." },
        "6e008797461a4c1ad99c5e59c8c7fc5517f66485b1f49681798e626786327e78",
      ],
      [
        { op: "archive", id: "a", expectedRevision: 2 },
        "525ed3e41c7f816010387317beea8b7d1ffca4752da08f574c7daebf79b5cec2",
      ],
      [
        { op: "revert", id: "a", expectedRevision: 3, targetRevision: 1, reason: "back" },
        "43928e9b7407f4a69b41ec6fef56a7bab58838de97666b2e6785038c5bd6e65f",
      ],
    ];
    for (const [fields, digest] of pre05)
      expect(commandDigest(validateCommand({ ...fields, requestId }))).toBe(digest);
  });

  it("normalizes predicates and refuses ones that cannot be", () => {
    expect(normalizePredicate("  Works at ")).toBe("works_at");
    expect(normalizePredicate("invested-in")).toBe("invested_in");
    expect(normalizePredicate("__reports  TO__")).toBe("reports_to");
    for (const raw of ["", "  ", "---", "9lives", "é", "x".repeat(65)])
      expect(() => normalizePredicate(raw)).toThrow(/AUTHORED_INVALID/);
  });

  it("defaults a link's label to the predicate as typed", () => {
    expect(validateCommand({ op: "link", ...edge })).toMatchObject({
      predicate: "works_at",
      label: "Works at",
    });
    expect(validateCommand({ op: "unlink", ...edge })).toMatchObject({ predicate: "works_at" });
    expect(validateCommand({ op: "unlink", ...edge })).not.toHaveProperty("label");
  });

  it.each([
    [
      "kind on patch",
      { op: "patch", requestId, id: "p", expectedRevision: 1, title: "x", kind: "fact" },
    ],
    [
      "visibility on patch",
      { op: "patch", requestId, id: "p", expectedRevision: 1, title: "x", visibility: "owner" },
    ],
    [
      "metadata on archive",
      { op: "archive", requestId, id: "p", expectedRevision: 1, metadata: {} },
    ],
    ["toId on create", { ...create(), toId: "q" }],
    [
      "predicate on patch",
      { op: "patch", requestId, id: "p", expectedRevision: 1, title: "x", predicate: "a" },
    ],
    ["link without toId", { op: "link", requestId, id: "p", expectedRevision: 1, predicate: "a" }],
    ["link without predicate", { op: "link", requestId, id: "p", expectedRevision: 1, toId: "q" }],
    ["self link", { op: "link", ...edge, toId: "p" }],
    ["title on link", { op: "link", ...edge, title: "x" }],
    ["namespace on link", { op: "link", ...edge, namespace: "memory" }],
    ["kind on link", { op: "link", ...edge, kind: "fact" }],
    ["label on unlink", { op: "unlink", ...edge, label: "x" }],
    ["validTo on unlink", { op: "unlink", ...edge, validTo: "2025-01-01" }],
    ["visibility on unlink", { op: "unlink", ...edge, visibility: "shared" }],
    ["reversed validity", { op: "link", ...edge, validFrom: "2025-01-02", validTo: "2025-01-01" }],
    ["impossible day", { op: "link", ...edge, validFrom: "2025-02-29" }],
    ["long label", { op: "link", ...edge, label: "l".repeat(201) }],
    ["empty label", { op: "link", ...edge, label: "" }],
    ["journal without day", { ...create(), kind: "journal" }],
    ["unknown kind", { ...create(), kind: "Fact" }],
    ["metadata array", { ...create(), metadata: [1] }],
    ["metadata null", { ...create(), metadata: null }],
  ])("rejects %s", (_name, input) => {
    expect(bad(input)).toThrow(/AUTHORED_INVALID/);
  });

  it("accepts a typed create and a fully dated link", () => {
    expect(
      validateCommand({
        ...create(),
        kind: "journal",
        occurredOn: "2024-02-29",
        visibility: "shared",
        metadata: { mood: "calm", n: [1, { x: null }] },
      }),
    ).toMatchObject({ kind: "journal", occurredOn: "2024-02-29" });
    expect(
      validateCommand({
        op: "link",
        ...edge,
        label: "Lead",
        validFrom: "2024-01-01",
        validTo: "2024-01-01",
        visibility: "shared",
      }),
    ).toMatchObject({ validFrom: "2024-01-01", validTo: "2024-01-01", visibility: "shared" });
  });

  it("checks the list filters and graph query", () => {
    expect(validateQuery({ op: "list", kind: "journal", occurredOn: "2026-12-27" })).toEqual({
      op: "list",
      kind: "journal",
      occurredOn: "2026-12-27",
    });
    expect(validateQuery({ op: "graph", id: "p", asOf: "2026-12-27" })).toEqual({
      op: "graph",
      id: "p",
      asOf: "2026-12-27",
    });
    expect(() => validateQuery({ op: "graph" })).toThrow(/requires id/);
    expect(() => validateQuery({ op: "list", kind: "nope" })).toThrow(/AUTHORED_INVALID/);
    expect(() => validateQuery({ op: "list", asOf: "2026-12-27" })).toThrow(/AUTHORED_INVALID/);
    expect(() => validateQuery({ op: "get", id: "p", kind: "fact" })).toThrow(/AUTHORED_INVALID/);
    expect(() => validateQuery({ op: "graph", id: "p", asOf: "today" })).toThrow(
      /AUTHORED_INVALID/,
    );
  });
});
