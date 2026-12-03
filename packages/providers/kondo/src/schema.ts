// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Caleb Sima

import type { AnalyticsTableSchema } from "@omnesis/source-sdk";

export const KONDO_MESSAGES_TABLE = "kondo_messages";

/**
 * One row per message beside the chat's day document, so a query or a watch
 * can address a single message. A row holds facts and ids only — never the
 * text, never a name — which is what lets a day rendered again yield the rows
 * it yielded before.
 *
 * Shared by every Kondo account on the gateway, so each row names its account
 * and a chat-day is deleted and rewritten within it.
 */
export const kondoMessagesSchema: AnalyticsTableSchema = {
  tableName: KONDO_MESSAGES_TABLE,
  displayName: "Kondo messages",
  description:
    "One row per LinkedIn message read through Kondo: when it was sent, by whom and in what kind of chat; never its text or a name",
  columns: [
    {
      name: "source_account_id",
      type: "VARCHAR",
      description: "Kondo account the chat was read as: the account half of the source id",
    },
    {
      name: "message_id",
      type: "VARCHAR",
      description:
        "Stable id of the message. Kondo sends none, so it is a digest of the chat, the instant, the direction and the text",
    },
    {
      name: "thread_key",
      type: "VARCHAR",
      description: "Kondo's key for the chat, the threadKey its day documents carry",
    },
    {
      name: "day",
      type: "VARCHAR",
      description: "UTC day of the message; with thread_key it names the chat's day document",
    },
    { name: "posted_at", type: "TIMESTAMPTZ", description: "When the message was sent" },
    {
      name: "from_self",
      type: "BOOLEAN",
      description:
        "Whether the account owner sent the message, as Kondo marks it; NULL when Kondo did not say",
      nullable: true,
    },
    {
      name: "conversation_kind",
      type: "VARCHAR",
      description: "dm for a chat with one other person, group-dm for a chat with several",
      allowedValues: ["dm", "group-dm"],
    },
    {
      name: "sender",
      type: "VARCHAR",
      description:
        "LinkedIn member id of whoever sent the message; NULL when the owner sent it or Kondo reported no id for the sender",
      nullable: true,
    },
  ],
  primaryKey: ["source_account_id", "message_id"],
  deleteKey: ["source_account_id", "thread_key", "day"],
  sharedDiscriminatorColumn: "source_account_id",
  semanticTimeColumn: "posted_at",
  record: {
    titleColumns: ["thread_key", "day"],
    titleTemplate: "{thread_key}:{day}",
    keyColumns: ["posted_at", "conversation_kind", "from_self", "sender"],
  },
  exampleQueries: [
    "SELECT thread_key, COUNT(*) AS received FROM kondo_messages WHERE from_self = false AND posted_at >= now() - INTERVAL 7 DAY GROUP BY 1 ORDER BY received DESC",
  ],
};
