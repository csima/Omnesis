---
"omnesis": patch
---

The `/v1/mail` routes find every Gmail draft again: `mode=drafts` and `/v1/mail/draft/:id` return a draft stored under its Gmail message id as well as one stored as `gmail-draft:<id>`, each once, and `xChiefOperationId` is read from the message's stored headers, so mail synced by the current collector reports it like mail synced before.
