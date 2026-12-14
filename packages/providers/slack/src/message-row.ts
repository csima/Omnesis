// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Caleb Sima

import { conversationKind, mentionedUserIds, permalink, tsMs } from "./types.js";
import type { Conversation, Identity, Message, SlackUser } from "./types.js";

/** Slack's built-in assistant is listed as an ordinary member, not as a bot. */
const SLACKBOT_ID = "USLACKBOT";

export function botUserIds(users: readonly SlackUser[]): ReadonlySet<string> {
  return new Set(users.filter((u) => u.is_bot).map((u) => u.id));
}

/** For each thread the account's own user posted in, the timestamp of their first message there. */
export function selfThreadStarts(
  messages: readonly Message[],
  identity: Identity,
): ReadonlyMap<string, string> {
  const starts = new Map<string, string>();
  for (const m of messages) {
    if (m.user !== identity.user_id) continue;
    const thread = m.thread_ts ?? m.ts;
    const known = starts.get(thread);
    if (known === undefined || m.ts < known) starts.set(thread, m.ts);
  }
  return starts;
}

/**
 * The one builder of a `slack_messages` row. A day read from Slack and a day
 * rebuilt from stored `raw` both pass through here, so a rewritten day whose
 * messages did not change produces the rows it produced before.
 */
export function messageRow(
  m: Message,
  conversation: Conversation,
  day: string,
  identity: Identity,
  owner: string,
  bots: ReadonlySet<string>,
  selfThreads: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const thread = m.thread_ts ?? m.ts;
  const selfStart = selfThreads.get(thread);
  return {
    source_account_id: owner,
    conversation_id: conversation.id,
    day,
    ts: m.ts,
    thread_ts: thread,
    user_id: m.user ?? null,
    text: m.text,
    raw: JSON.stringify(m),
    posted_at: new Date(tsMs(m.ts)).toISOString(),
    source_url: permalink(identity, conversation.id, m.ts, m.thread_ts),
    self_id: identity.user_id,
    from_self: m.user === identity.user_id,
    mentions_self: mentionedUserIds(m.text).includes(identity.user_id),
    automated: !m.user || m.subtype === "bot_message" || m.user === SLACKBOT_ID || bots.has(m.user),
    conversation_kind: conversationKind(conversation),
    replies_to_self:
      m.user !== identity.user_id && thread !== m.ts && selfStart !== undefined && selfStart < m.ts,
  };
}
