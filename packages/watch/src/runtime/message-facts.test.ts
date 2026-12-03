// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Caleb Sima

/**
 * One firing per message meant for the owner, decided from the row alone.
 *
 * A chat source that journals one row per message can carry the facts a watch
 * needs as columns: who wrote it, whether it names the owner, whether a bot
 * posted it, and what kind of conversation it sits in. A row predicate over
 * those is the whole decision — no recall, no judge, no model — so "tell me
 * about each message I should see" is a trip-wire rather than a question asked
 * of a day's document.
 *
 * What the predicate has to survive is everything that is not a new message:
 * the owner's own posts, a bot naming them, the same row coming round changed,
 * a first sync replaying history, a row written before the facts existed, and
 * an old row the journal is only now seeing for the first time.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { watchDslSchema } from "../dsl/schema.js";
import { Ontology } from "../ontology/snapshot.js";
import { AnalyticsDatabase } from "../universe/analytics.js";
import { validateWatch } from "../validator/validate.js";
import { WatchEngine } from "./engine.js";
import { CountingJudge, ScriptedRecall } from "./providers.js";
import type { JournalEvent } from "../journal/event.js";
import type { WatchTrace } from "./trace.js";

const ontology = Ontology.parse({
  fingerprint: "message-facts",
  sources: [],
  analyticsTables: [
    {
      tableName: "slack_messages",
      displayName: "Slack messages",
      description: "Indexed messages and replies",
      sourceId: "slack",
      columns: [
        { name: "source_account_id", type: "VARCHAR" },
        { name: "conversation_id", type: "VARCHAR" },
        { name: "day", type: "VARCHAR" },
        { name: "ts", type: "VARCHAR" },
        { name: "thread_ts", type: "VARCHAR" },
        { name: "user_id", type: "VARCHAR", nullable: true },
        { name: "text", type: "VARCHAR" },
        { name: "raw", type: "JSON" },
        { name: "posted_at", type: "TIMESTAMPTZ" },
        { name: "source_url", type: "VARCHAR" },
        { name: "self_id", type: "VARCHAR" },
        { name: "from_self", type: "BOOLEAN", nullable: true },
        { name: "mentions_self", type: "BOOLEAN", nullable: true },
        { name: "automated", type: "BOOLEAN", nullable: true },
        {
          name: "conversation_kind",
          type: "VARCHAR",
          nullable: true,
          allowedValues: ["dm", "group-dm", "channel", "private-channel"],
        },
      ],
      primaryKey: ["source_account_id", "conversation_id", "day", "ts"],
      semanticTimeColumn: "posted_at",
    },
    {
      tableName: "kondo_messages",
      displayName: "Kondo messages",
      description: "One row per LinkedIn message read through Kondo",
      sourceId: "kondo",
      columns: [
        { name: "source_account_id", type: "VARCHAR" },
        { name: "message_id", type: "VARCHAR" },
        { name: "thread_key", type: "VARCHAR" },
        { name: "day", type: "VARCHAR" },
        { name: "posted_at", type: "TIMESTAMPTZ" },
        { name: "from_self", type: "BOOLEAN", nullable: true },
        { name: "conversation_kind", type: "VARCHAR", allowedValues: ["dm", "group-dm"] },
        { name: "sender", type: "VARCHAR", nullable: true },
      ],
      primaryKey: ["source_account_id", "message_id"],
      semanticTimeColumn: "posted_at",
    },
  ],
  people: [],
});

/** The definition as an owner would save it. */
const DEFINITION = {
  watch: {
    name: "slack-message-for-me",
    firing_policy: "stays_active",
    nodes: [
      {
        id: "message",
        type: "source.analytics_row",
        table: "slack_messages",
        op: ["inserted"],
        predicate:
          "from_self = false AND automated = false AND (mentions_self = true OR conversation_kind = 'dm') AND posted_at >= TIMESTAMPTZ '2026-12-01T00:00:00Z'",
        backfill: "ignore",
        output_map: {
          conversation_id: "$e.row.conversation_id",
          ts: "$e.row.ts",
          user_id: "$e.row.user_id",
          text: "$e.row.text",
          posted_at: "$e.row.posted_at",
          source_url: "$e.row.source_url",
        },
      },
    ],
    sink: {
      input: "message",
      output_map: {
        conversation_id: "$n.message.conversation_id",
        ts: "$n.message.ts",
        user_id: "$n.message.user_id",
        text: "$n.message.text",
        posted_at: "$n.message.posted_at",
        source_url: "$n.message.source_url",
      },
    },
  },
};

const minute = (n: number): string => new Date(Date.UTC(2026, 11, 3, 9, n)).toISOString();
const slackTs = (iso: string): string => `${Date.parse(iso) / 1000}.000000`;

interface Arrival {
  op?: "inserted" | "updated";
  backfill?: boolean;
  postedAt?: string;
  row?: Record<string, unknown>;
}

/** A message row reaching the journal. Defaults to a colleague's channel message. */
function message(seq: number, arrival: Arrival = {}): JournalEvent {
  const postedAt = arrival.postedAt ?? minute(seq);
  const ts = slackTs(postedAt);
  const pk = {
    source_account_id: "TEXAMPLE-USELF00",
    conversation_id: "CEXAMPLE",
    day: postedAt.slice(0, 10),
    ts,
  };
  return {
    seq,
    kind: "analytics.row",
    occurredAt: postedAt,
    observedAt: minute(seq),
    payload: {
      op: arrival.op ?? "inserted",
      table: "slack_messages",
      sourceId: "slack:TEXAMPLE-USELF00",
      pk,
      row: {
        ...pk,
        thread_ts: ts,
        user_id: "UOTHER0",
        text: "Example message",
        raw: JSON.stringify({ ts, text: "Example message", user: "UOTHER0" }),
        posted_at: postedAt,
        source_url: `https://example-workshop.slack.com/archives/CEXAMPLE/p${ts.replace(".", "")}`,
        self_id: "USELF00",
        from_self: false,
        mentions_self: false,
        automated: false,
        conversation_kind: "channel",
        ...arrival.row,
      },
      ...(arrival.backfill === undefined ? {} : { backfill: arrival.backfill }),
    },
  };
}

const MENTION = { text: "Can <@USELF00> review the draft?", mentions_self: true };
const DIRECT = { conversation_id: "DEXAMPLE", conversation_kind: "dm", text: "Lunch on Thursday?" };

const emptyFixtures = mkdtempSync(join(tmpdir(), "omnesis-watch-message-facts-"));
afterAll(() => rmSync(emptyFixtures, { recursive: true, force: true }));

async function run(
  journal: JournalEvent[],
  definition: { watch: unknown } = DEFINITION,
): Promise<WatchTrace> {
  const result = validateWatch(definition, ontology);
  expect(
    result.valid,
    `the definition must be one an owner could save: ${result.diagnostics.map((d) => `${d.code} ${d.message}`).join("; ")}`,
  ).toBe(true);

  // Query-only, the shape a host wires: the rows live beside the journal, and
  // the predicate is the first thing an arriving row meets.
  const store = await AnalyticsDatabase.materialize(ontology, emptyFixtures, "projections");
  try {
    return await new WatchEngine({
      watch: watchDslSchema.parse(definition).watch,
      ontology,
      journal,
      analytics: { query: (sql, values) => store.query(sql, values) },
      judge: new CountingJudge(),
      recall: new ScriptedRecall([], 0),
    }).run();
  } finally {
    store.close();
  }
}

const texts = (trace: WatchTrace): unknown[] => trace.firings.map((f) => f.payload.text);

describe("a watch on the messages meant for the owner", () => {
  it("fires once for a message that mentions them, and once for a direct message", async () => {
    const trace = await run([message(1, { row: MENTION }), message(2, { row: DIRECT })]);
    expect(texts(trace)).toEqual([MENTION.text, DIRECT.text]);
    expect(trace.firings[0]?.payload).toMatchObject({
      conversation_id: "CEXAMPLE",
      user_id: "UOTHER0",
      ts: slackTs(minute(1)),
    });
  });

  it("stays quiet for a channel message that is neither", async () => {
    const trace = await run([
      message(1),
      message(2, { row: { conversation_kind: "group-dm", conversation_id: "GEXAMPLE" } }),
    ]);
    expect(trace.firings).toHaveLength(0);
  });

  it("does not fire for the owner's own message", async () => {
    const own = { user_id: "USELF00", from_self: true };
    const trace = await run([
      message(1, { row: { ...DIRECT, ...own } }),
      message(2, { row: { ...MENTION, ...own } }),
    ]);
    expect(trace.firings).toHaveLength(0);
  });

  it("does not fire for a bot, even one that names them or writes to them directly", async () => {
    const bot = { user_id: "UBUILD0", automated: true };
    const trace = await run([
      message(1, { row: { ...MENTION, ...bot } }),
      message(2, { row: { ...DIRECT, ...bot } }),
    ]);
    expect(trace.firings).toHaveLength(0);
  });

  it("does not fire again when the same message comes round changed", async () => {
    const trace = await run([
      message(1, { row: MENTION }),
      message(2, {
        op: "updated",
        postedAt: minute(1),
        row: { ...MENTION, text: "Can <@USELF00> review the final draft?" },
      }),
    ]);
    expect(texts(trace)).toEqual([MENTION.text]);
  });

  it("does not fire for a row a first sync replayed", async () => {
    const trace = await run([
      message(1, { backfill: true, row: MENTION }),
      message(2, { backfill: true, row: DIRECT }),
      message(3, { row: DIRECT }),
    ]);
    expect(trace.firings, "a replayed row woke the watch").toHaveLength(1);
  });

  it("does not fire for a row written before the facts existed", async () => {
    // An installation that gains the columns keeps its old rows, with NULL in
    // each. A NULL fact decides nothing: it is not `false`, so the row is not
    // "from someone else", and the predicate is not true.
    const unknown = { from_self: null, mentions_self: null, automated: null };
    const trace = await run([
      message(1, { row: { ...DIRECT, ...unknown } }),
      message(2, { row: { ...MENTION, ...unknown, conversation_kind: null } }),
      message(3, { row: { ...DIRECT, from_self: null } }),
      message(4, { row: { ...DIRECT, automated: null } }),
    ]);
    expect(trace.firings, "a row with unknown facts was read as a match").toHaveLength(0);
  });

  it("does not fire for a months-old message the journal is seeing for the first time", async () => {
    // `inserted` means new to the journal. A day rewritten because a thread on
    // it gained a reply delivers its old rows too, and a row the journal never
    // saw arrives as an insert that is live traffic, not a replay. Only the
    // row's own time tells it from a message that was just posted.
    const trace = await run([
      message(1, { postedAt: "2026-08-14T15:30:00.000Z", row: MENTION }),
      message(2, { postedAt: "2026-11-30T23:59:59.000Z", row: DIRECT }),
      message(3, { row: DIRECT }),
    ]);
    expect(texts(trace)).toEqual([DIRECT.text]);
    expect(trace.firings[0]?.payload.posted_at).toBe(minute(3));
  });
});

/**
 * A source whose rows carry no text at all: LinkedIn messages read through
 * Kondo. The row says who sent the message and in what chat, which is enough
 * to decide; the words stay in the chat's day document.
 */
const LINKEDIN_DEFINITION = {
  watch: {
    name: "linkedin-message-for-me",
    firing_policy: "stays_active",
    nodes: [
      {
        id: "message",
        type: "source.analytics_row",
        table: "kondo_messages",
        op: ["inserted"],
        predicate: "from_self = false AND posted_at >= TIMESTAMPTZ '2026-12-01T00:00:00Z'",
        backfill: "ignore",
        output_map: {
          message_id: "$e.row.message_id",
          thread_key: "$e.row.thread_key",
          day: "$e.row.day",
          sender: "$e.row.sender",
          conversation_kind: "$e.row.conversation_kind",
          posted_at: "$e.row.posted_at",
        },
      },
    ],
    sink: {
      input: "message",
      output_map: {
        message_id: "$n.message.message_id",
        thread_key: "$n.message.thread_key",
        day: "$n.message.day",
        sender: "$n.message.sender",
        conversation_kind: "$n.message.conversation_kind",
        posted_at: "$n.message.posted_at",
      },
    },
  },
};

/** A LinkedIn message row reaching the journal. Defaults to one from the other person in a chat. */
function linkedinMessage(seq: number, arrival: Arrival = {}): JournalEvent {
  const postedAt = arrival.postedAt ?? minute(seq);
  const pk = {
    source_account_id: "100000001",
    message_id: String(arrival.row?.message_id ?? seq.toString(16).padStart(24, "0")),
  };
  return {
    seq,
    kind: "analytics.row",
    occurredAt: postedAt,
    observedAt: minute(seq),
    payload: {
      op: arrival.op ?? "inserted",
      table: "kondo_messages",
      sourceId: "kondo:100000001",
      pk,
      row: {
        thread_key: "thread-example",
        day: postedAt.slice(0, 10),
        posted_at: postedAt,
        from_self: false,
        conversation_kind: "dm",
        sender: "100000002",
        ...arrival.row,
        ...pk,
      },
      ...(arrival.backfill === undefined ? {} : { backfill: arrival.backfill }),
    },
  };
}

const ids = (trace: WatchTrace): unknown[] => trace.firings.map((f) => f.payload.message_id);

describe("a watch on each LinkedIn message someone else sent", () => {
  const runLinkedin = (journal: JournalEvent[]) => run(journal, LINKEDIN_DEFINITION);

  it("fires once per message, in a chat with one person or with several", async () => {
    const trace = await runLinkedin([
      linkedinMessage(1),
      linkedinMessage(2, {
        row: { thread_key: "thread-group", conversation_kind: "group-dm", sender: "100000003" },
      }),
    ]);
    expect(trace.firings.map((f) => f.payload)).toEqual([
      {
        message_id: "000000000000000000000001",
        thread_key: "thread-example",
        day: "2026-12-03",
        sender: "100000002",
        conversation_kind: "dm",
        posted_at: minute(1),
      },
      {
        message_id: "000000000000000000000002",
        thread_key: "thread-group",
        day: "2026-12-03",
        sender: "100000003",
        conversation_kind: "group-dm",
        posted_at: minute(2),
      },
    ]);
  });

  it("does not fire for the owner's own message", async () => {
    const trace = await runLinkedin([
      linkedinMessage(1, { row: { from_self: true, sender: null } }),
    ]);
    expect(trace.firings).toHaveLength(0);
  });

  it("does not fire for a message Kondo did not say who sent", async () => {
    // NULL is not `false`: a message the source could not attribute is not
    // read as someone else's.
    const trace = await runLinkedin([
      linkedinMessage(1, { row: { from_self: null, sender: null } }),
    ]);
    expect(trace.firings, "an unattributed message was read as a match").toHaveLength(0);
  });

  it("does not fire again when a day is written again", async () => {
    // A chat-day's rows are deleted and rewritten with the day. An unchanged
    // row never reaches the journal again; one that did change arrives as an
    // update, which this watch does not subscribe to.
    const trace = await runLinkedin([
      linkedinMessage(1),
      linkedinMessage(2, {
        op: "updated",
        postedAt: minute(1),
        row: { message_id: "000000000000000000000001", conversation_kind: "group-dm" },
      }),
      linkedinMessage(3),
    ]);
    expect(ids(trace)).toEqual(["000000000000000000000001", "000000000000000000000003"]);
  });

  it("does not fire for a row a first sync replayed, or for an old message seen for the first time", async () => {
    const trace = await runLinkedin([
      linkedinMessage(1, { backfill: true }),
      linkedinMessage(2, { postedAt: "2026-11-30T23:59:59.000Z" }),
      linkedinMessage(3),
    ]);
    expect(ids(trace)).toEqual(["000000000000000000000003"]);
  });
});
