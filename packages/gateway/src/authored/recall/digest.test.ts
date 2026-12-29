// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { describe, expect, it } from "vitest";
import {
  buildDay,
  DIGEST_LIMITS,
  DIGEST_MARKER,
  DIGEST_SOURCE,
  type DigestSuggestion,
  type RecallItem,
} from "./digest.js";

// Every fixture below is invented. Names, places and companies are fictional.
const DAY = "2026-03-14";
const T0 = Date.UTC(2026, 2, 14, 8, 0, 0);
const minutes = (n: number): number => T0 + n * 60_000;

function item(overrides: Partial<RecallItem> & { id: string }): RecallItem {
  return {
    title: "Untitled entry",
    text: "",
    timestamp: T0,
    source: "authored",
    kind: "journal",
    ...overrides,
  };
}

const journalMorning = item({
  id: "authored:journal/2026-03-14-morning",
  title: "Morning",
  timestamp: minutes(15),
  text: [
    "# Saturday",
    "",
    "Long run along the river with Maya before the rain.",
    "I prefer window seats on long flights.",
    "I will send the Q4 budget review to Jamie by Friday.",
    "Maybe I should try the new bakery on Example Street?",
    "- [ ] Book the marathon entry form",
    "- [x] Water the plants",
    "> I will never use tabs, said David.",
  ].join("\n"),
});

const journalEvening = item({
  id: "authored:journal/2026-03-14-evening",
  title: "Evening",
  timestamp: minutes(720),
  text: [
    "Dinner at Riverside.",
    "Remember that my daughter's birthday is June 3.",
    "I always book aisle seats for short hops.",
    "I never got the invoice from the print shop.",
    "I think I will move the standup, not sure yet.",
    "I live in Lisbon.",
  ].join("\n"),
});

const meetingNote = item({
  id: "authored:memory/studio-northstar-sync",
  title: "Northstar sync",
  kind: "note",
  timestamp: minutes(240),
  text: "Agreed scope for the spring release. We agreed to ship the beta before April 1.",
});

const inboundMail = item({
  id: "mail:thread/7f3a",
  title: "Lunch next week?",
  kind: "message",
  source: "mail",
  timestamp: minutes(90),
  text: "Hi! I prefer Thursdays. I will bring the slides. — Sarah",
});

const titles = (s: readonly DigestSuggestion[]): string[] => s.map((x) => x.title);

describe("buildDay contract", () => {
  it("returns the day, chronological entries and explicit suggestions", () => {
    const digest = buildDay(DAY, [journalEvening, inboundMail, meetingNote, journalMorning]);
    expect(digest.day).toBe(DAY);
    expect(digest.entries.map((e) => e.id)).toEqual([
      journalMorning.id,
      inboundMail.id,
      meetingNote.id,
      journalEvening.id,
    ]);
    expect(digest.entries[0]).toMatchObject({
      title: "Morning",
      timestamp: minutes(15),
      source: "authored",
    });
    expect(digest.suggestions.map((s) => [s.kind, s.title])).toEqual([
      ["preference", "I prefer window seats on long flights"],
      ["commitment", "I will send the Q4 budget review to Jamie by Friday"],
      ["commitment", "Book the marathon entry form"],
      ["commitment", "We agreed to ship the beta before April 1"],
      ["fact", "My daughter's birthday is June 3"],
      ["preference", "I always book aisle seats for short hops"],
      ["fact", "I live in Lisbon"],
    ]);
  });

  it("is deterministic and independent of input order", () => {
    const items = [journalEvening, inboundMail, meetingNote, journalMorning];
    const a = buildDay(DAY, items);
    const b = buildDay(DAY, [...items].reverse());
    expect(b).toEqual(a);
    expect(JSON.stringify(buildDay(DAY, items))).toBe(JSON.stringify(a));
  });

  it("does not mutate its input", () => {
    const items = [journalMorning, journalEvening];
    const frozen = Object.freeze(items.map((i) => Object.freeze({ ...i })));
    expect(() => buildDay(DAY, frozen)).not.toThrow();
  });

  it("gives a statement the same stable id on every day and rerun", () => {
    const first = buildDay(DAY, [journalMorning]).suggestions[0]!;
    const later = buildDay("2026-03-20", [
      item({ id: "authored:journal/x", text: "I prefer window seats on long flights." }),
    ]).suggestions[0]!;
    expect(first.id).toMatch(/^digest:preference:[0-9a-f]{16}$/);
    expect(later.id).toBe(first.id);
  });

  it("returns empty results for no items", () => {
    expect(buildDay(DAY, [])).toEqual({ day: DAY, entries: [], suggestions: [] });
  });
});

describe("day and option validation fails closed", () => {
  it.each([
    ["empty", ""],
    ["no padding", "2026-3-14"],
    ["timestamp", "2026-03-14T00:00:00Z"],
    ["impossible date", "2026-02-30"],
    ["month 13", "2026-13-01"],
    ["not a string", 20260314],
  ])("rejects %s", (_name, day) => {
    expect(() => buildDay(day as string, [])).toThrow(/AUTHORED_INVALID/);
  });

  it("accepts a leap day", () => {
    expect(buildDay("2028-02-29", []).day).toBe("2028-02-29");
  });

  it("rejects a non-array item list and malformed options", () => {
    expect(() => buildDay(DAY, null as unknown as RecallItem[])).toThrow(/AUTHORED_INVALID/);
    expect(() => buildDay(DAY, [], { extractKinds: "journal" as unknown as string[] })).toThrow(
      /AUTHORED_INVALID/,
    );
    expect(() => buildDay(DAY, [], null as unknown as undefined)).toThrow(/AUTHORED_INVALID/);
  });
});

describe("malformed items are skipped", () => {
  const good = item({ id: "authored:journal/good", title: "Good" });
  it.each([
    ["null", null],
    ["string", "authored:journal/x"],
    ["empty id", { ...good, id: "" }],
    ["padded id", { ...good, id: " authored:x" }],
    ["control char id", { ...good, id: "authored:\u0000x" }],
    ["oversized id", { ...good, id: "a".repeat(DIGEST_LIMITS.idMax + 1) }],
    ["missing text", { ...good, text: undefined }],
    ["numeric title", { ...good, title: 7 }],
    ["NaN timestamp", { ...good, timestamp: Number.NaN }],
    ["negative timestamp", { ...good, timestamp: -1 }],
    ["string timestamp", { ...good, timestamp: "1" }],
    ["blank source", { ...good, source: "   " }],
    ["numeric kind", { ...good, kind: 3 }],
  ])("skips %s", (_name, bad) => {
    const digest = buildDay(DAY, [bad as unknown as RecallItem, good]);
    expect(digest.entries.map((e) => e.id)).toEqual(["authored:journal/good"]);
  });
});

describe("daily log entries", () => {
  it("dedupes by id, keeping the earliest copy", () => {
    const early = item({ id: "authored:journal/a", title: "Early", timestamp: minutes(1) });
    const late = item({ id: "authored:journal/a", title: "Late", timestamp: minutes(2) });
    const digest = buildDay(DAY, [late, early]);
    expect(digest.entries).toHaveLength(1);
    expect(digest.entries[0]!.title).toBe("Early");
  });

  it("dedupes identical content arriving from two sources", () => {
    const a = item({
      id: "mail:1",
      source: "mail",
      kind: "message",
      title: "Q4 budget",
      text: "Final numbers attached.",
    });
    const b = item({
      id: "mail:2",
      source: "mail",
      kind: "message",
      title: "Q4 Budget!",
      text: "Final numbers  attached",
      timestamp: minutes(5),
    });
    expect(buildDay(DAY, [a, b]).entries.map((e) => e.id)).toEqual(["mail:1"]);
  });

  it("summarizes Markdown as bounded plain text and keeps the original id", () => {
    const long = item({
      id: "authored:journal/long",
      title: "  A   **busy**\n day  ",
      text: [
        "## Notes",
        "Met with [Jamie](https://example.com/jamie) at `Northstar` to review *the* plan.",
        "```",
        "const secret = 1;",
        "```",
        "<!-- hidden -->",
        "---",
        ...Array.from(
          { length: 40 },
          (_v, i) => `Sentence number ${i} about the heart-rate trend.`,
        ),
      ].join("\n"),
    });
    const [entry] = buildDay(DAY, [long]).entries;
    expect(entry!.id).toBe("authored:journal/long");
    expect(entry!.title).toBe("A **busy** day");
    expect(entry!.summary.startsWith("Met with Jamie at Northstar to review the plan.")).toBe(true);
    expect(entry!.summary).not.toMatch(/https|const|hidden|Notes|---/);
    expect(entry!.summary.length).toBeLessThanOrEqual(DIGEST_LIMITS.summaryMax);
    expect(entry!.summary.endsWith("…")).toBe(true);
  });

  it("bounds titles and labels an empty one", () => {
    const digest = buildDay(DAY, [
      item({ id: "a", title: "t".repeat(500) }),
      item({ id: "b", title: "", timestamp: minutes(1), text: "Short." }),
    ]);
    expect(digest.entries[0]!.title.length).toBeLessThanOrEqual(DIGEST_LIMITS.titleMax);
    expect(digest.entries[1]!.title).toBe("Untitled");
  });

  it("caps entries and keeps manual entries when over the cap", () => {
    const noise = Array.from({ length: DIGEST_LIMITS.entries + 50 }, (_v, i) =>
      item({
        id: `mail:${String(i).padStart(4, "0")}`,
        source: "mail",
        kind: "message",
        title: `Newsletter ${i}`,
        timestamp: minutes(i),
      }),
    );
    const manual = item({
      id: "authored:journal/late",
      title: "Late journal",
      timestamp: minutes(10_000),
    });
    const digest = buildDay(DAY, [...noise, manual]);
    expect(digest.entries).toHaveLength(DIGEST_LIMITS.entries);
    expect(digest.entries.at(-1)!.id).toBe("authored:journal/late");
    const times = digest.entries.map((e) => e.timestamp);
    expect([...times].sort((x, y) => x - y)).toEqual(times);
  });

  it("drops secret-like sentences from summaries", () => {
    const digest = buildDay(DAY, [
      item({
        id: "authored:journal/wifi",
        title: "Cabin trip",
        text: "Arrived at the cabin. The wifi password is hunter-orange-42. Lake was calm.",
      }),
    ]);
    expect(digest.entries[0]!.summary).toBe("Arrived at the cabin. Lake was calm.");
  });
});

describe("self-citation guard", () => {
  it.each([
    ["digest source", { source: DIGEST_SOURCE }],
    ["digest kind", { kind: "digest" }],
    ["digest id", { id: "digest:2026-03-13" }],
    ["marker in text", { text: `${DIGEST_MARKER}\nI prefer window seats on long flights.` }],
  ])("ignores generated content by %s", (_name, patch) => {
    const generated = item({
      id: "authored:journal/2026-03-13-daily",
      title: "Daily log",
      text: "I prefer window seats on long flights.",
      ...patch,
    });
    expect(buildDay(DAY, [generated])).toEqual({ day: DAY, entries: [], suggestions: [] });
  });
});

describe("sensitive sources are excluded by default", () => {
  it.each([
    ["health source", { source: "health" }],
    ["bank source", { source: "bank-feed" }],
    ["vault source", { source: "onepassword" }],
    ["medical kind", { kind: "medical-record" }],
    ["finance kind", { source: "authored", kind: "finance" }],
    [
      "verification code title",
      { source: "mail", kind: "message", title: "Your verification code" },
    ],
    [
      "password reset title",
      { source: "mail", kind: "message", title: "Password reset requested" },
    ],
    ["secret in title", { title: "api key: sk-test-abcdefghijklmnop" }],
  ])("drops %s entirely", (_name, patch) => {
    const sensitive = item({
      id: "x:1",
      title: "Item",
      text: "I prefer window seats on long flights.",
      ...patch,
    });
    expect(buildDay(DAY, [sensitive]).entries).toEqual([]);
    expect(buildDay(DAY, [sensitive]).suggestions).toEqual([]);
  });

  it("keeps an ordinary journal entry that mentions a sensitive topic but suggests nothing from it", () => {
    const digest = buildDay(DAY, [
      item({
        id: "authored:journal/checkup",
        text: "I will see the doctor by Friday. I will renew the mortgage by June 1.",
      }),
    ]);
    expect(digest.entries).toHaveLength(1);
    expect(digest.suggestions).toEqual([]);
  });
});

describe("explicit statement extraction", () => {
  const one = (text: string, kind = "journal") =>
    buildDay(DAY, [item({ id: "authored:journal/t", kind, text })]).suggestions;

  it.each([
    [
      "I prefer tea over coffee in the afternoon.",
      "preference",
      "I prefer tea over coffee in the afternoon",
    ],
    [
      "I’d rather take the train to the offsite.",
      "preference",
      "I'd rather take the train to the offsite",
    ],
    ["I don't like meetings before nine.", "preference", "I don't like meetings before nine"],
    ["I never schedule calls on Fridays.", "preference", "I never schedule calls on Fridays"],
    ["I always need a printed agenda.", "preference", "I always need a printed agenda"],
    [
      "My favorite editor is the blue notebook.",
      "preference",
      "My favorite editor is the blue notebook",
    ],
    [
      "Please always summarize threads in bullets.",
      "preference",
      "Please always summarize threads in bullets",
    ],
    ["I'll call Maya tomorrow afternoon.", "commitment", "I'll call Maya tomorrow afternoon"],
    [
      "We promised to deliver the mockups on Monday.",
      "commitment",
      "We promised to deliver the mockups on Monday",
    ],
    [
      "I need to file the expense report by Tuesday.",
      "commitment",
      "I need to file the expense report by Tuesday",
    ],
    ["Remember to water the ferns tomorrow.", "commitment", "Remember to water the ferns tomorrow"],
    ["Todo: order more printer paper", "commitment", "Order more printer paper"],
    [
      "Remember that the studio closes at six on Sundays.",
      "fact",
      "The studio closes at six on Sundays",
    ],
    ["Note to self: the spare key is with David.", "fact", "The spare key is with David"],
    ["I work at Northstar as a designer.", "fact", "I work at Northstar as a designer"],
    [
      "We moved to 42 Example Street last spring.",
      "fact",
      "We moved to 42 Example Street last spring",
    ],
    ["My manager is Sarah.", "fact", "My manager is Sarah"],
    ["Remember: I prefer aisle seats.", "preference", "I prefer aisle seats"],
    ["I'll be at the venue by six.", "commitment", "I'll be at the venue by six"],
    ["Todo: call the venue today", "commitment", "Call the venue today"],
    ["I owe Jamie a reply on the proposal.", "commitment", "I owe Jamie a reply on the proposal"],
  ])("extracts %j", (text, kind, title) => {
    const [suggestion] = one(text);
    expect(suggestion).toMatchObject({ kind, title });
  });

  it.each([
    ["a question", "Will I prefer the new office?"],
    ["a hedge", "I will probably call Maya tomorrow."],
    ["a hypothetical", "I will join if the weather holds."],
    ["an opinion of mine", "I think the plan is fine."],
    ["a past event", "I never got the parcel."],
    ["need without deadline", "I need to think about the offsite."],
    ["a mood", "My manager is busy today."],
    ["a vague fact", "The weather was lovely."],
    ["a shrug", "We will see."],
    ["a sentiment", "I will never forget that sunset."],
    ["a vague promise", "I'll be there."],
    ["a transient flagged note", "FYI: Jamie is out next week."],
    ["a quote line", "> I will always back you up."],
    ["quoted speech", 'She said "I will handle it" twice.'],
    ["a finished task", "- [x] Send the invoice to the print shop"],
    ["a too-short task", "- [ ] Call"],
    ["code", "```\nI will refactor everything by Friday.\n```"],
    ["a heading", "## I will win the marathon by May"],
    ["a gate code", "Remember: the gate code is 48213."],
    ["a secret token", "I will rotate ghp_abcdefghijklmnopqrstuvwxyz0123 by Friday."],
    ["a card number", "Remember that my card is 4111 1111 1111 1111."],
    ["an oversized statement", `I will ${"really ".repeat(60)}finish the deck by Friday.`],
  ])("ignores %s", (_name, text) => {
    expect(one(text)).toEqual([]);
  });

  it("extracts only from owner-written kinds by default", () => {
    expect(buildDay(DAY, [inboundMail]).suggestions).toEqual([]);
    expect(one("I prefer green tea.", "decision")).toEqual([]);
    expect(one("I prefer green tea every morning.", "note")).toHaveLength(1);
  });

  it("honors caller-chosen extraction kinds", () => {
    const digest = buildDay(DAY, [inboundMail, journalMorning], { extractKinds: ["Message"] });
    expect(titles(digest.suggestions)).toEqual(["I prefer Thursdays", "I will bring the slides"]);
    expect(buildDay(DAY, [journalMorning], { extractKinds: [] }).suggestions).toEqual([]);
  });

  it("splits sentences within a line and across list items", () => {
    const suggestions = one(
      "Busy day. I will email the venue by Monday. I prefer quiet tables at dinner.\n1. I'll print the agenda tonight",
    );
    expect(titles(suggestions)).toEqual([
      "I will email the venue by Monday",
      "I prefer quiet tables at dinner",
      "I'll print the agenda tonight",
    ]);
  });
});

describe("suggestion evidence and dedupe", () => {
  it("merges the same statement across items and cites every original id in order", () => {
    const a = item({
      id: "authored:journal/a",
      timestamp: minutes(1),
      title: "Morning",
      text: "I prefer tea over coffee.",
    });
    const b = item({
      id: "authored:memory/b",
      kind: "note",
      timestamp: minutes(2),
      title: "Standup",
      text: "i prefer TEA over coffee!",
    });
    const [suggestion, ...rest] = buildDay(DAY, [b, a]).suggestions;
    expect(rest).toEqual([]);
    expect(suggestion!.evidence).toEqual(["authored:journal/a", "authored:memory/b"]);
    expect(suggestion!.title).toBe("I prefer tea over coffee");
    // The text is the statement alone; the evidence stays structured.
    expect(suggestion!.markdown).toBe("I prefer tea over coffee");
  });

  it("never writes evidence ids, titles or links into the suggestion text", () => {
    const [suggestion] = buildDay(DAY, [
      item({
        id: "authored:3e8f3d62-3243-43cc-95a6-cdeb295a11c9:1",
        title: "[Click](https://example.com/x) <b>now</b>",
        text: "I prefer tea over coffee.",
      }),
    ]).suggestions;
    expect(suggestion!.evidence).toEqual(["authored:3e8f3d62-3243-43cc-95a6-cdeb295a11c9:1"]);
    expect(suggestion!.markdown).toBe(suggestion!.title);
    expect(`${suggestion!.title}\n${suggestion!.markdown}`).not.toMatch(
      /authored:|3e8f3d62|Evidence|Click|https|`|<|>/,
    );
  });

  it("keeps the whole statement as the text when the title is shortened", () => {
    const long = `I prefer ${"quiet corner tables near the window ".repeat(5).trim()}`;
    const [suggestion] = buildDay(DAY, [
      item({ id: "authored:journal/long", text: `${long}.` }),
    ]).suggestions;
    expect(suggestion!.title.length).toBeLessThanOrEqual(DIGEST_LIMITS.titleMax);
    expect(suggestion!.title).not.toBe(suggestion!.markdown);
    expect(suggestion!.markdown).toBe(long);
  });

  it("caps evidence per suggestion", () => {
    const repeats = Array.from({ length: 9 }, (_v, i) =>
      item({
        id: `authored:journal/${i}`,
        timestamp: minutes(i),
        title: `Entry ${i}`,
        text: `Day part ${i}. I prefer tea over coffee.`,
      }),
    );
    const [suggestion] = buildDay(DAY, repeats).suggestions;
    expect(suggestion!.evidence).toHaveLength(DIGEST_LIMITS.evidence);
    expect(suggestion!.evidence[0]).toBe("authored:journal/0");
  });

  it("keeps an unusual id verbatim as evidence and out of the text", () => {
    const [suggestion] = buildDay(DAY, [
      item({ id: "authored:odd`id", text: "I prefer tea over coffee." }),
    ]).suggestions;
    expect(suggestion!.evidence).toEqual(["authored:odd`id"]);
    expect(suggestion!.markdown).toBe("I prefer tea over coffee");
  });

  it("suppresses statements already in typed memory", () => {
    const existing = item({
      id: "authored:memory/pref-window",
      kind: "preference",
      title: "I prefer window seats on long flights",
      text: "Owner confirmed.",
      timestamp: minutes(0),
    });
    const existingFact = item({
      id: "authored:memory/fact-birthday",
      kind: "fact",
      title: "Family dates",
      text: "Remember that my daughter's birthday is June 3.",
      timestamp: minutes(1),
    });
    const digest = buildDay(DAY, [existing, existingFact, journalMorning, journalEvening]);
    expect(titles(digest.suggestions)).not.toContain("I prefer window seats on long flights");
    expect(titles(digest.suggestions)).not.toContain("My daughter's birthday is June 3");
    expect(digest.entries.map((e) => e.id)).toContain("authored:memory/pref-window");
  });

  it("caps suggestions overall and per item", () => {
    const busy = Array.from({ length: 12 }, (_v, i) =>
      item({
        id: `authored:journal/busy-${i}`,
        timestamp: minutes(i),
        text: Array.from({ length: 8 }, (_w, j) => `I will finish task ${i}-${j} by Friday.`).join(
          "\n",
        ),
      }),
    );
    const digest = buildDay(DAY, busy);
    expect(digest.suggestions).toHaveLength(DIGEST_LIMITS.suggestions);
    const perItem = new Map<string, number>();
    for (const s of digest.suggestions)
      perItem.set(s.evidence[0]!, (perItem.get(s.evidence[0]!) ?? 0) + 1);
    expect(Math.max(...perItem.values())).toBeLessThanOrEqual(DIGEST_LIMITS.suggestionsPerItem);
    expect(digest.suggestions.every((s) => s.title.length <= DIGEST_LIMITS.titleMax)).toBe(true);
  });

  it("bounds the number of items it reads", () => {
    const flood = Array.from({ length: DIGEST_LIMITS.items + 10 }, (_v, i) =>
      item({
        id: `authored:journal/${String(i).padStart(5, "0")}`,
        timestamp: minutes(i),
        title: `Entry ${i}`,
      }),
    );
    const late = item({
      id: "authored:journal/zz-late",
      timestamp: minutes(99_999),
      text: "I prefer tea over coffee.",
    });
    expect(buildDay(DAY, [...flood, late]).suggestions).toEqual([]);
  });
});
