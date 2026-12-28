// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { describe, expect, test } from "vitest";
import {
  COMMON_PREDICATES,
  JOURNAL_NAMESPACE,
  MEMORY_KINDS,
  MEMORY_NAMESPACE,
  adjacentDay,
  createCommand,
  dayKey,
  dayOf,
  edgeFrom,
  edgeKey,
  excerpt,
  filterMemory,
  groupByDay,
  isDay,
  isMemory,
  journalSlug,
  journalTitle,
  kindCounts,
  kindOf,
  linkCommand,
  memoryFeatures,
  memorySlug,
  normalizePredicate,
  rangeProblems,
  shiftDay,
  unlinkCommand,
  visibilityOf,
  // @ts-expect-error — portal is plain JS without sibling declarations.
} from "./model.js";

type Page = {
  id: string;
  namespace: string;
  slug: string;
  title: string;
  markdown: string;
  revision: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  kind?: string;
  visibility?: string;
  occurredOn?: string;
};

const fixture = (over: Partial<Page> = {}): Page => ({
  id: "auth_fictional_1",
  namespace: "memory",
  slug: "quiet-hours-0a1b2c3d",
  title: "Quiet hours",
  markdown: "No calls after nine.",
  revision: 1,
  archived: false,
  createdAt: new Date(2026, 5, 3, 9).getTime(),
  updatedAt: new Date(2026, 5, 3, 9).getTime(),
  ...over,
});

const ALL_KINDS = ["decision", "fact", "preference", "note", "person", "company", "commitment", "journal"];
const fixedId = () => "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

describe("memoryFeatures", () => {
  test("is null without a capability description", () => {
    expect(memoryFeatures(null)).toBeNull();
    expect(memoryFeatures(undefined)).toBeNull();
  });

  test("a gateway that predates kinds offers decisions only, no journal and no graph", () => {
    const features = memoryFeatures({ version: 1, query: ["get", "history", "list"], command: ["create", "patch"] });
    expect(features).toEqual({ typed: false, kinds: ["decision"], journal: false, graph: false });
  });

  test("a decision-only kinds list is not typed", () => {
    expect(memoryFeatures({ version: 1, kinds: ["decision"] })?.typed).toBe(false);
  });

  test("typed kinds come back in display order; journal is separate; unknown kinds are ignored", () => {
    const features = memoryFeatures({ version: 1, kinds: [...ALL_KINDS].reverse().concat("telepathy"), query: [], command: [] });
    expect(features.typed).toBe(true);
    expect(features.kinds).toEqual(MEMORY_KINDS);
    expect(features.journal).toBe(true);
  });

  test("the journal needs the journal kind advertised", () => {
    expect(memoryFeatures({ version: 1, kinds: ["fact", "decision"] }).journal).toBe(false);
  });

  test("related items need the graph query and both link and unlink", () => {
    const base = { version: 1, kinds: ALL_KINDS };
    expect(memoryFeatures({ ...base, query: ["graph"], command: ["link", "unlink"] }).graph).toBe(true);
    expect(memoryFeatures({ ...base, query: ["graph"], command: ["link"] }).graph).toBe(false);
    expect(memoryFeatures({ ...base, query: [], command: ["link", "unlink"] }).graph).toBe(false);
  });
});

describe("record kind, visibility and day", () => {
  test("legacy records are shared decisions", () => {
    expect(kindOf(fixture())).toBe("decision");
    expect(visibilityOf(fixture())).toBe("shared");
  });

  test("typed records keep their kind and visibility; unknown kinds are 'other'", () => {
    expect(kindOf(fixture({ kind: "person" }))).toBe("person");
    expect(kindOf(fixture({ kind: "telepathy" }))).toBe("other");
    expect(visibilityOf(fixture({ kind: "fact", visibility: "shared" }))).toBe("shared");
    expect(visibilityOf(fixture({ kind: "fact" }))).toBe("owner");
  });

  test("a record's day is its occurredOn, else its local creation day", () => {
    expect(dayOf(fixture({ occurredOn: "2026-01-02" }))).toBe("2026-01-02");
    expect(dayOf(fixture({ occurredOn: "2026-02-30" }))).toBe("2026-06-03");
    expect(dayOf(fixture())).toBe("2026-06-03");
  });
});

describe("names the portal chooses", () => {
  test("memory slugs keep title words and add a random suffix", () => {
    expect(memorySlug("Quiet hours", "fact", fixedId)).toBe("quiet-hours-0a1b2c3d");
    expect(memorySlug("会議", "person", fixedId)).toBe("person-0a1b2c3d");
  });

  test("memory slugs stay within the name limit", () => {
    const slug = memorySlug("word ".repeat(80), "note", fixedId);
    expect(slug.length).toBeLessThanOrEqual(80);
    expect(slug).toMatch(/^[a-z0-9-]+-0a1b2c3d$/);
    expect(slug).not.toContain("--");
  });

  test("journal slugs are the day and a suffix", () => {
    expect(journalSlug("2026-06-03", fixedId)).toBe("2026-06-03-0a1b2c3d");
  });

  test("journal titles use the first line without Markdown markers", () => {
    expect(journalTitle("\n\n## Walked the **dog**\nmore")).toBe("Walked the dog");
    expect(journalTitle("- [x] Sent the draft")).toBe("Sent the draft");
    expect(journalTitle("   \n ")).toBe("");
    const long = journalTitle("a".repeat(100), 20);
    expect([...long]).toHaveLength(20);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("calendar days", () => {
  test("isDay accepts only real dates", () => {
    expect(isDay("2028-02-29")).toBe(true);
    expect(isDay("2026-02-29")).toBe(false);
    expect(isDay("2026-6-3")).toBe(false);
    expect(isDay(20260603)).toBe(false);
  });

  test("shiftDay crosses months and years", () => {
    expect(shiftDay("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftDay("2026-03-01", -1)).toBe("2026-02-28");
  });

  test("dayKey is the local day", () => {
    expect(dayKey(new Date(2026, 0, 9, 23, 59))).toBe("2026-01-09");
  });

  test("groupByDay sorts days newest first and entries oldest first, hiding forgotten ones", () => {
    const pages = [
      fixture({ id: "b", kind: "journal", occurredOn: "2026-06-03", createdAt: 20 }),
      fixture({ id: "a", kind: "journal", occurredOn: "2026-06-03", createdAt: 10 }),
      fixture({ id: "c", kind: "journal", occurredOn: "2026-06-01", createdAt: 30 }),
      fixture({ id: "d", kind: "journal", occurredOn: "2026-06-02", createdAt: 40, archived: true }),
    ];
    const groups = groupByDay(pages);
    expect(groups.map((group: { day: string }) => group.day)).toEqual(["2026-06-03", "2026-06-01"]);
    expect(groups[0].entries.map((page: Page) => page.id)).toEqual(["a", "b"]);
    expect(groupByDay(pages, { showForgotten: true }).map((group: { day: string }) => group.day))
      .toEqual(["2026-06-03", "2026-06-02", "2026-06-01"]);
  });

  test("adjacentDay finds the nearest day with entries", () => {
    const groups = [{ day: "2026-06-09" }, { day: "2026-06-05" }, { day: "2026-06-01" }];
    expect(adjacentDay(groups, "2026-06-06", -1)).toBe("2026-06-05");
    expect(adjacentDay(groups, "2026-06-06", 1)).toBe("2026-06-09");
    expect(adjacentDay(groups, "2026-06-09", 1)).toBeNull();
  });
});

describe("the memory list", () => {
  const pages = [
    fixture({ id: "1", kind: "fact", title: "Office wifi", markdown: "Second floor", updatedAt: 3 }),
    fixture({ id: "2", kind: "person", title: "Sam Rivera", markdown: "Met at the fictional fair", updatedAt: 5 }),
    fixture({ id: "3", kind: "fact", title: "Old fact", archived: true, updatedAt: 9 }),
    fixture({ id: "4", kind: "journal", title: "Diary", updatedAt: 7 }),
    fixture({ id: "5", title: "Legacy decision", updatedAt: 1 }),
  ];

  test("journal entries are not memories", () => {
    expect(isMemory(pages[3])).toBe(false);
    expect(isMemory(pages[4])).toBe(true);
  });

  test("filters by kind, forgotten state and every word, newest edit first", () => {
    expect(filterMemory(pages).map((page: Page) => page.id)).toEqual(["2", "1", "5"]);
    expect(filterMemory(pages, { kind: "fact" }).map((page: Page) => page.id)).toEqual(["1"]);
    expect(filterMemory(pages, { forgotten: true }).map((page: Page) => page.id)).toEqual(["3"]);
    expect(filterMemory(pages, { text: "fictional SAM" }).map((page: Page) => page.id)).toEqual(["2"]);
    expect(filterMemory(pages, { text: "nothing-matches" })).toEqual([]);
  });

  test("counts active memories per kind", () => {
    expect(kindCounts(pages)).toEqual({ fact: 1, person: 1, decision: 1 });
  });

  test("excerpt strips Markdown and shortens", () => {
    expect(excerpt("# Title\n\nSee [the notes](https://example.invalid) and **this**.")).toBe("Title See the notes and this.");
    expect([...excerpt("word ".repeat(100), 30)]).toHaveLength(30);
  });
});

describe("createCommand", () => {
  const typed = memoryFeatures({ version: 1, kinds: ALL_KINDS });
  const legacy = memoryFeatures({ version: 1 });

  test("typed memories are owner-only unless shared, filed under memory", () => {
    expect(createCommand({ kind: "fact", title: "Office wifi", markdown: "" }, typed, fixedId)).toEqual({
      op: "create",
      namespace: MEMORY_NAMESPACE,
      slug: "office-wifi-0a1b2c3d",
      title: "Office wifi",
      markdown: "Office wifi",
      kind: "fact",
      visibility: "owner",
    });
    const shared = createCommand({ kind: "fact", title: "T", markdown: "Body", shared: true, occurredOn: "2026-06-03" }, typed, fixedId);
    expect(shared).toMatchObject({ visibility: "shared", occurredOn: "2026-06-03", markdown: "Body" });
  });

  test("journal entries carry their day and live under journal", () => {
    expect(createCommand({ kind: "journal", title: "Walked", markdown: "Walked", occurredOn: "2026-06-03" }, typed, fixedId))
      .toMatchObject({ namespace: JOURNAL_NAMESPACE, slug: "2026-06-03-0a1b2c3d", kind: "journal", occurredOn: "2026-06-03", visibility: "owner" });
  });

  test("a legacy gateway gets exactly the legacy fields", () => {
    const command = createCommand({ kind: "decision", title: "Quiet hours", markdown: "", occurredOn: "2026-06-03", shared: true }, legacy, fixedId);
    expect(Object.keys(command).sort()).toEqual(["markdown", "namespace", "op", "slug", "title"]);
  });

  test("refuses what the gateway does not advertise", () => {
    expect(() => createCommand({ kind: "fact", title: "T", markdown: "" }, legacy, fixedId)).toThrow();
    const noJournal = memoryFeatures({ version: 1, kinds: ["fact", "decision"] });
    expect(() => createCommand({ kind: "journal", title: "T", markdown: "", occurredOn: "2026-06-03" }, noJournal, fixedId)).toThrow();
  });

  test("a reason is sent only when given", () => {
    expect(createCommand({ kind: "fact", title: "T", markdown: "", reason: "  " }, typed, fixedId)).not.toHaveProperty("reason");
    expect(createCommand({ kind: "fact", title: "T", markdown: "", reason: " why " }, typed, fixedId).reason).toBe("why");
  });
});

describe("relationships", () => {
  test("normalizePredicate keeps what the store accepts", () => {
    expect(normalizePredicate("Mentored by")).toBe("mentored_by");
    expect(normalizePredicate("  Café owner!! ")).toBe("cafe_owner");
    expect(normalizePredicate("2nd cousin")).toBe("nd_cousin");
    expect(normalizePredicate("会議")).toBeNull();
    expect(normalizePredicate("x".repeat(100))).toHaveLength(64);
    for (const predicate of COMMON_PREDICATES) expect(normalizePredicate(predicate)).toBe(predicate);
  });

  test("edgeFrom tells the direction and the other end", () => {
    const edge = { fromId: "a", toId: "b", predicate: "knows" };
    expect(edgeFrom(edge, "a")).toEqual({ outgoing: true, otherId: "b" });
    expect(edgeFrom(edge, "b")).toEqual({ outgoing: false, otherId: "a" });
  });

  test("edgeKey separates edges that differ only by start day", () => {
    const edge = { fromId: "a", toId: "b", predicate: "works_at" };
    expect(edgeKey(edge)).not.toBe(edgeKey({ ...edge, validFrom: "2026-01-01" }));
  });

  test("rangeProblems checks each day and their order", () => {
    expect(rangeProblems({})).toEqual({});
    expect(rangeProblems({ validFrom: "2026-13-01" })).toEqual({ validFrom: "memory.validation.day" });
    expect(rangeProblems({ validFrom: "2026-06-02", validTo: "2026-06-01" })).toEqual({ validTo: "memory.validation.rangeOrder" });
    expect(rangeProblems({ validFrom: "2026-06-01", validTo: "2026-06-01" })).toEqual({});
  });

  test("link and unlink commands send only what was given", () => {
    const source = fixture({ id: "a", revision: 4 });
    expect(linkCommand(source, { toId: "b", predicate: "knows" }))
      .toEqual({ op: "link", id: "a", expectedRevision: 4, toId: "b", predicate: "knows" });
    expect(linkCommand(source, { toId: "b", predicate: "mentored_by", label: " Mentored by ", validFrom: "2026-01-01", validTo: "2026-12-31" }))
      .toMatchObject({ label: "Mentored by", validFrom: "2026-01-01", validTo: "2026-12-31" });
    expect(unlinkCommand({ fromId: "c", toId: "a", predicate: "about", validFrom: "2026-01-01" }, 7))
      .toEqual({ op: "unlink", id: "c", expectedRevision: 7, toId: "a", predicate: "about", validFrom: "2026-01-01" });
    expect(unlinkCommand({ fromId: "c", toId: "a", predicate: "about" }, 7)).not.toHaveProperty("validFrom");
  });
});
