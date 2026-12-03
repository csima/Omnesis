---
"omnesis": patch
---

Kondo now writes one row per LinkedIn message beside each chat's day document. The `kondo_messages` table holds facts and ids only, never the text or a name: the chat's `thread_key` and `day`, `posted_at`, `from_self` (as Kondo marks the message; NULL when it did not say), `conversation_kind` (`dm` or `group-dm`) and the `sender`'s LinkedIn member id, so a query or a watch can pick out single messages. A chat-day's rows are rewritten with the day and a day read again yields the rows it yielded before. Rows appear as chats next show activity; a resync fills in the history.
