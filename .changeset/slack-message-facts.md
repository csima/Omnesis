---
"omnesis": patch
---

Slack message rows now say who a message is for. Every `slack_messages` row carries `from_self`, `mentions_self` (a mention of the account's own user by ID; `@here`, `@channel` and `@everyone` do not count), `automated` (a bot or app user, Slackbot, or no user posted it), `conversation_kind` (`dm`, `group-dm`, `channel` or `private-channel`) and `replies_to_self` (someone else replied in a thread after the account's own user posted in it), so a query or a watch can pick out single messages without matching text. The gateway adds the columns to an existing table in place; a row already stored holds NULL in them until its conversation day next changes. A daily Slack document also records someone who both posted and was mentioned under both roles, where the mention used to be dropped.
