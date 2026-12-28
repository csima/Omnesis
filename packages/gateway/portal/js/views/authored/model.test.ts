// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { describe, expect, test } from "vitest";
import {
  MARKDOWN_MAX,
  NAME_MAX,
  TITLE_MAX,
  collapseUnchanged,
  commandFingerprint,
  createRetryIntent,
  diffLines,
  diffSummary,
  draftProblems,
  filterPages,
  isDirty,
  nameProblem,
  namespacesOf,
  newRequestId,
  previousRevision,
  suggestSlug,
  titleProblem,
  // @ts-expect-error — portal is plain JS without sibling declarations.
} from "./model.js";

type Page = { id: string; namespace: string; slug: string; title: string; archived: boolean; updatedAt: number; revision: number };
const fixture = (over: Partial<Page>): Page => ({
  id: "auth_fictional", namespace: "household", slug: "quiet-hours", title: "Quiet hours",
  archived: false, updatedAt: 1, revision: 1, ...over,
});

describe("validation mirrors the contract", () => {
  test("names are lowercase, start with a letter or digit, and stay within 80", () => {
    expect(nameProblem("garden-2027")).toBeNull();
    expect(nameProblem("9lives")).toBeNull();
    expect(nameProblem("")).toBe("authored.validation.required");
    expect(nameProblem("-lead")).toBe("authored.validation.nameShape");
    expect(nameProblem("Upper")).toBe("authored.validation.nameShape");
    expect(nameProblem("with_space ")).toBe("authored.validation.nameShape");
    expect(nameProblem("a".repeat(NAME_MAX))).toBeNull();
    expect(nameProblem("a".repeat(NAME_MAX + 1))).toBe("authored.validation.nameTooLong");
  });

  test("title and text count characters and refuse blank values", () => {
    expect(titleProblem("   ")).toBe("authored.validation.required");
    expect(titleProblem("😀".repeat(TITLE_MAX))).toBeNull();
    expect(titleProblem("x".repeat(TITLE_MAX + 1))).toBe("authored.validation.titleTooLong");
    expect(draftProblems({ title: "T", markdown: "x".repeat(MARKDOWN_MAX + 1) })).toEqual({ markdown: "authored.validation.markdownTooLong" });
    expect(draftProblems({ namespace: "", slug: "ok", title: "T", markdown: "M" }, { create: true })).toEqual({ namespace: "authored.validation.required" });
    expect(draftProblems({ namespace: "", slug: "", title: "T", markdown: "M" })).toEqual({});
  });

  test("a suggested slug is a valid name", () => {
    expect(suggestSlug("Café rules: Sunday — no screens!")).toBe("cafe-rules-sunday-no-screens");
    expect(suggestSlug("日本")).toBe("");
    const long = suggestSlug(`${"word ".repeat(40)}`);
    expect(long.length).toBeLessThanOrEqual(NAME_MAX);
    expect(nameProblem(long)).toBeNull();
  });
});

describe("list helpers", () => {
  const pages = [
    fixture({ id: "a", slug: "quiet-hours", updatedAt: 3 }),
    fixture({ id: "b", namespace: "travel", slug: "window-seat", title: "Window seat", updatedAt: 5 }),
    fixture({ id: "c", slug: "old-rule", title: "Old rule", archived: true, updatedAt: 9 }),
  ];

  test("archived records stay hidden until asked for, newest first", () => {
    expect(filterPages(pages).map((p: Page) => p.id)).toEqual(["b", "a"]);
    expect(filterPages(pages, { showArchived: true }).map((p: Page) => p.id)).toEqual(["c", "b", "a"]);
    expect(filterPages(pages, { namespace: "travel" }).map((p: Page) => p.id)).toEqual(["b"]);
    expect(filterPages(pages, { text: "SEAT travel" }).map((p: Page) => p.id)).toEqual(["b"]);
    expect(filterPages(pages, { text: "seat household" })).toEqual([]);
    expect(namespacesOf(pages)).toEqual(["household", "travel"]);
  });

  test("dirty means title or text changed", () => {
    const base = { title: "T", markdown: "M" };
    expect(isDirty({ ...base }, base)).toBe(false);
    expect(isDirty({ ...base, markdown: "M2" }, base)).toBe(true);
    expect(isDirty(null, base)).toBe(false);
  });

  test("the default comparison is the revision just below", () => {
    const history = [fixture({ revision: 4 }), fixture({ revision: 3 }), fixture({ revision: 1 })];
    expect(previousRevision(history, 4)).toBe(3);
    expect(previousRevision(history, 3)).toBe(1);
    expect(previousRevision(history, 1)).toBeNull();
  });
});

describe("line comparison", () => {
  test("added, removed and kept lines carry both line numbers", () => {
    const rows = diffLines("one\ntwo\nthree", "one\n2\nthree\nfour");
    expect(rows).toEqual([
      { kind: "same", text: "one", oldLine: 1, newLine: 1 },
      { kind: "added", text: "2", oldLine: null, newLine: 2 },
      { kind: "removed", text: "two", oldLine: 2, newLine: null },
      { kind: "same", text: "three", oldLine: 3, newLine: 3 },
      { kind: "added", text: "four", oldLine: null, newLine: 4 },
    ]);
    expect(diffSummary(rows)).toEqual({ added: 2, removed: 1 });
  });

  test("identical, empty and CRLF texts compare cleanly", () => {
    expect(diffSummary(diffLines("a\r\nb", "a\nb"))).toEqual({ added: 0, removed: 0 });
    expect(diffLines("", "")).toEqual([]);
    expect(diffLines("", "x")).toEqual([{ kind: "added", text: "x", oldLine: null, newLine: 1 }]);
  });

  test("huge inputs fall back instead of building the whole table", () => {
    const rows = diffLines("a\nb\nc", "x\ny", { maxCells: 1 });
    expect(diffSummary(rows)).toEqual({ added: 2, removed: 3 });
  });

  test("long unchanged runs collapse to counted gaps", () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const after = before.replace("line 10", "line ten");
    const collapsed = collapseUnchanged(diffLines(before, after), 2);
    expect(collapsed[0]).toEqual({ kind: "gap", count: 8 });
    expect(collapsed.at(-1)).toEqual({ kind: "gap", count: 7 });
    expect(collapsed.filter((r: { kind: string }) => r.kind !== "gap")).toHaveLength(6);
  });
});

describe("retry identity", () => {
  test("a resend of the same command reuses its requestId until the outcome is definite", () => {
    let n = 0;
    const intent = createRetryIntent(() => `id-${++n}`);
    const command = { op: "patch", id: "a", expectedRevision: 2, title: "T" };
    expect(intent.prepare(command).requestId).toBe("id-1");
    intent.settle(true);
    expect(intent.prepare({ ...command }).requestId).toBe("id-1");
    expect(intent.prepare({ ...command, title: "T2" }).requestId).toBe("id-2");
    intent.settle(false);
    expect(intent.pendingRequestId).toBeNull();
    expect(intent.prepare({ ...command, title: "T2" }).requestId).toBe("id-3");
  });

  test("fingerprints ignore the requestId and key order", () => {
    expect(commandFingerprint({ op: "patch", requestId: "x", id: "a" })).toBe(commandFingerprint({ id: "a", op: "patch", requestId: "y" }));
  });

  test("request ids are version-4 UUIDs", () => {
    expect(newRequestId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
