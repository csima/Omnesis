// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Caleb Sima

import { describe, it, expect } from "vitest";
import { CHANNEL, IDENTITY } from "./fake-slack.js";
import { botUserIds, messageRow, selfThreadStarts } from "./message-row.js";
import { messagesSchema } from "./schemas.js";
import { messageSchema, slackTs } from "./types.js";
import type { Conversation, Message, SlackUser } from "./types.js";

const OWNER = "TEXAMPLE-USELF00";
const DAY = "2026-05-19";
const TS = slackTs(Date.parse("2026-05-19T10:00:00Z"));
const DM: Conversation = { id: "DEXAMPLE", is_im: true, user: "UOTHER0" };
const USERS: SlackUser[] = [
  { id: "USELF00", name: "alex" },
  { id: "UOTHER0", name: "river" },
  { id: "UBUILD0", name: "build-notices", is_bot: true },
  { id: "USLACKBOT", name: "slackbot", is_bot: false },
];
const bots = botUserIds(USERS);
const row = (message: Partial<Message>, conversation: Conversation = CHANNEL) =>
  messageRow(
    messageSchema.parse({ ts: TS, text: "Example message", ...message }),
    conversation,
    DAY,
    IDENTITY,
    OWNER,
    bots,
    new Map(),
  );
const facts = (r: Record<string, unknown>) => ({
  from_self: r.from_self,
  mentions_self: r.mentions_self,
  automated: r.automated,
  conversation_kind: r.conversation_kind,
});

describe("Slack message rows", () => {
  it("writes exactly the declared columns", () => {
    expect(Object.keys(row({ user: "UOTHER0" })).sort()).toEqual(
      messagesSchema.columns.map((c) => c.name).sort(),
    );
  });
  it("marks a direct message from someone else", () => {
    expect(facts(row({ user: "UOTHER0", text: "Lunch on Thursday?" }, DM))).toEqual({
      from_self: false,
      mentions_self: false,
      automated: false,
      conversation_kind: "dm",
    });
  });
  it("marks a channel message that mentions the owner", () => {
    expect(facts(row({ user: "UOTHER0", text: "Can <@USELF00> review the draft?" }))).toEqual({
      from_self: false,
      mentions_self: true,
      automated: false,
      conversation_kind: "channel",
    });
  });
  it("marks the owner's own message, even when it names them", () => {
    expect(facts(row({ user: "USELF00", text: "Note for <@USELF00>" }))).toEqual({
      from_self: true,
      mentions_self: true,
      automated: false,
      conversation_kind: "channel",
    });
  });
  it("marks a message from a bot user, a bot subtype, no author and Slackbot as automated", () => {
    expect(facts(row({ user: "UBUILD0", text: "Build passed for <@USELF00>" }))).toMatchObject({
      from_self: false,
      mentions_self: true,
      automated: true,
    });
    expect(row({ subtype: "bot_message", text: "Webhook notice" })).toMatchObject({
      user_id: null,
      from_self: false,
      automated: true,
    });
    expect(row({ text: "No author" }).automated).toBe(true);
    expect(row({ user: "USLACKBOT", text: "Reminder" }, DM).automated).toBe(true);
  });
  it("does not read a broadcast or another person's mention as a mention of the owner", () => {
    for (const text of [
      "<!channel> the room moved",
      "<!here> standup now",
      "<!everyone> welcome",
      "@channel plain text",
      "Thanks <@UOTHER0>",
      "<!subteam^SEXAMPLE> rota is out",
    ])
      expect(row({ user: "UOTHER0", text }).mentions_self, text).toBe(false);
  });
  it("names every kind of conversation", () => {
    const kind = (c: Conversation) => row({ user: "UOTHER0" }, c).conversation_kind;
    expect(kind({ id: "GEXAMPLE", is_mpim: true })).toBe("group-dm");
    expect(kind({ id: "CPRIVATE", is_private: true })).toBe("private-channel");
    const declared = messagesSchema.columns.find((c) => c.name === "conversation_kind");
    expect(declared?.allowedValues).toEqual(["dm", "group-dm", "channel", "private-channel"]);
  });
  it("builds the same row from a message read back out of its stored raw", () => {
    const fresh = row(
      {
        user: "UOTHER0",
        text: "Thread root for <@USELF00>",
        reply_count: 2,
        latest_reply: slackTs(Date.parse("2026-05-20T08:00:00Z")),
        edited: { ts: slackTs(Date.parse("2026-05-19T10:05:00Z")) },
        files: [{ name: "agenda.txt", permalink: "https://example.com/agenda" }],
      },
      DM,
    );
    const stored = messageRow(
      messageSchema.parse(JSON.parse(fresh.raw as string)),
      DM,
      DAY,
      IDENTITY,
      OWNER,
      bots,
      new Map(),
    );
    expect(JSON.stringify(stored)).toBe(JSON.stringify(fresh));
  });
  it("marks a reply from someone else only after the owner posted in the thread", () => {
    const at = (minute: number) =>
      slackTs(Date.parse(`2026-05-19T10:${String(minute).padStart(2, "0")}:00Z`));
    const root = at(0);
    const thread = [
      { ts: root, user: "UOTHER0", text: "Draft agenda" },
      { ts: at(1), thread_ts: root, user: "UOTHER0", text: "Any additions?" },
      { ts: at(2), thread_ts: root, user: "USELF00", text: "Add the budget item" },
      { ts: at(3), thread_ts: root, user: "UOTHER0", text: "Added" },
      { ts: at(4), user: "UOTHER0", text: "Unrelated message" },
    ].map((m) => messageSchema.parse(m));
    const starts = selfThreadStarts(thread, IDENTITY);
    expect(
      thread.map((m) => messageRow(m, CHANNEL, DAY, IDENTITY, OWNER, bots, starts).replies_to_self),
    ).toEqual([false, false, false, true, false]);
  });
  it("marks a reply in a thread the owner started", () => {
    const root = slackTs(Date.parse("2026-05-19T11:00:00Z"));
    const reply = slackTs(Date.parse("2026-05-19T11:05:00Z"));
    const thread = [
      { ts: root, user: "USELF00", text: "Who can cover Friday?" },
      { ts: reply, thread_ts: root, user: "UOTHER0", text: "I can" },
    ].map((m) => messageSchema.parse(m));
    const starts = selfThreadStarts(thread, IDENTITY);
    expect(
      thread.map((m) => messageRow(m, CHANNEL, DAY, IDENTITY, OWNER, bots, starts).replies_to_self),
    ).toEqual([false, true]);
  });
});
