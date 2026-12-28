# Authored pages (fork module)

Fork-owned module under `packages/gateway/src/authored/`. It stores owner- and
agent-authored Markdown pages with immutable history. It is **off by default**:
start the gateway with `OMNESIS_AUTHORED=1` (read once from the boot
environment; worker threads inherit it). While off, every authored write or
read fails with `AUTHORED_FORBIDDEN`. The tables always exist (additive, empty).

PR01/02 deliver the store and command contract only. HTTP, MCP, grants and the
portal are separate PRs and must call `readAuthored` / `WriteGate.writeAuthored`
with an actor derived from the trusted caller, never from request input.

Typed records (kind, visibility, day, metadata) and the page graph
(`link`/`unlink`/`graph`) are described in `docs/authored-records.md`.

## Layout

| Path                | Role                                                                       |
| ------------------- | -------------------------------------------------------------------------- |
| `authored/domain/`  | Types, validation, access rules, errors. No gateway imports.               |
| `authored/store/`   | Keyed migration, transactional command handler, reads, write-gate binding. |
| `authored/index.ts` | The only import surface for shared code.                                   |
| `authored/tests/`   | Synthetic unit, store and real-writer-worker tests.                        |

Shared edits are registration only: `data/keyed-migrations.ts` (one spread),
`data/schema.ts` (one call for fresh installs), `scheduler/writer-handlers.ts`
and `scheduler/write-ops.ts` (`authored.command`, priority `user`, plus error
rehydration), `write-gate.ts` (`writeAuthored`).

## Database

Migration key `2026-12-27-csima-authored-core` (permanent; `invalidatesSourceCursors: false`).

| Table                | Purpose                                                                                                                                |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `authored_pages`     | Head: id (server UUID), namespace, slug (unique together, immutable), title, markdown, revision, archived, created/updated epoch ms.   |
| `authored_revisions` | One immutable snapshot per revision (UPDATE/DELETE blocked by triggers): op, actor, reason, request id, input digest, `reverted_from`. |
| `authored_receipts`  | `(actor_id, request_id)` primary key; input digest, page, revision, change sequence.                                                   |
| `authored_events`    | Append-only change sequence (audit/outbox feed for later PRs). No bodies.                                                              |

Later keys add the edge table (`2026-12-28-csima-authored-graph`) and record
columns (`2026-12-28-csima-authored-records`); see `docs/authored-records.md`.

## Behavior

- Commands: `create | patch | archive | restore | revert`, plus `link | unlink`
  (`docs/authored-records.md`). Every command needs a
  UUID `requestId`; updates need `expectedRevision` equal to the head
  (compare-and-set). Create's precondition is that the namespace/slug is absent.
- One `BEGIN IMMEDIATE` transaction per command: receipt lookup, access and
  revision checks, head update, snapshot, event and receipt commit together or
  not at all. Of two racers on one base, one wins; the other gets
  `AUTHORED_CONFLICT` and writes nothing.
- Idempotency: an identical retry returns the original revision with
  `replayed: true` and adds no rows, provided the actor can still see and write
  the page. The same `requestId` with different input is `AUTHORED_CONFLICT`.
  Request ids are scoped to the actor.
- Archive/restore/revert each create a new revision; history is never rewritten.
  Revert copies the title/markdown of `targetRevision` (must be older). Archived
  pages reject patch and revert; list includes archived pages.
- Patch must change something; namespace and slug are immutable.
- Bounds (server side): namespace/slug 1-80 chars `[a-z0-9][a-z0-9-]*`, title
  1-200, markdown 1-65536, reason <=500, actor id <=200, list/history <=1000 rows.
- Access: owner bypasses namespace and write checks. A non-owner must hold the
  namespace; writing also needs `write: true`. A page in an unheld namespace is
  `AUTHORED_NOT_FOUND` for get, history and writes (existence stays hidden);
  creating or listing a namespace the actor names but lacks is
  `AUTHORED_FORBIDDEN`. Unscoped list returns only the actor's namespaces.
- Errors carry stable codes `AUTHORED_CONFLICT`, `AUTHORED_INVALID`,
  `AUTHORED_NOT_FOUND`, `AUTHORED_FORBIDDEN` as both `error.code` and the
  message prefix, and are rehydrated across the writer-worker boundary.
