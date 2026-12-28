# Authored recall: search, evidence, proposals and the daily journal

Recall sits on top of the authored module (`docs/authored-access.md`) and the
typed records it keeps (`docs/authored-records.md`). It gives the owner:

- one search over their active Memory and Journal pages and their Omnesis
  sources;
- the evidence behind every hit, checked again on every read;
- proposed Memory facts that the owner accepts or rejects;
- an opt-in daily Journal page with proposed facts, written when the owner
  first reads recall after a day ends.

Agents get one read-only tool over the authored pages they can already list
and read.

The code lives in `packages/gateway/src/authored/recall/`. Nothing in it calls
a model.

## Turning it on

1. Start the gateway with `OMNESIS_AUTHORED=1` and `OMNESIS_AUTHORED_RECALL=1`.
   Both must be exactly `1` and are read once at boot. If either is off:
   - the routes below are not mounted;
   - the MCP tool is not listed;
   - the writer command refuses every request.
2. **Optional: the daily journal.** The owner opts in with the `settings`
   command. It is off by default.

### What it writes

Recall writes only pages that nobody but the owner can read: typed records
(`docs/authored-records.md`) created with `visibility: "owner"`. After every
page it creates, recall checks that the store recorded the page as
`visibility: "owner"`. If not, the whole command rolls back.

## The owner: portal routes

Both routes work like the authored routes:

- **Guard:** `scope.portalAdmin()`. The caller needs a portal session with
  admin scope and the CSRF header. Bearer tokens get 403; a request without a
  session gets 401.
- **Body:** at most 1 MB. Unknown keys are refused.
- **Actor:** always the owner.
- **Errors:** `{ error, code }`. Codes and statuses:

| Code                 | Status |
| -------------------- | ------ |
| `AUTHORED_INVALID`   | 400    |
| `AUTHORED_FORBIDDEN` | 403    |
| `AUTHORED_NOT_FOUND` | 404    |
| `AUTHORED_CONFLICT`  | 409    |

```
POST /api/authored/v1/recall/query
POST /api/authored/v1/recall/command
```

### Shapes

```ts
type EvidenceRef =
  | { source: "authored"; pageId: string; revision: number }
  | { source: "document"; documentId: string; contentHash: string };

type Evidence = EvidenceRef & {
  status: "current" | "changed" | "withdrawn";
  title?: string; // not when withdrawn
  namespace?: string; // authored refs
  sourceId?: string; // document refs; an opaque label
};

type RecallHit = {
  ref: EvidenceRef;
  scope: "memory" | "journal" | "sources";
  title: string;
  snippet: string; // plain text, at most 280 characters
  score: number; // comparable only within one response
  updatedAt: number; // epoch ms
  citable: boolean; // false for pages recall wrote itself
  // authored hits:
  namespace?: string;
  slug?: string;
  kind?: string;
  occurredOn?: string;
  revision?: number;
  // document hits:
  sourceId?: string;
  createdAt?: number;
};

type Proposal = {
  id: string; // "prop_<24 hex>" (owner) or "digest:<kind>:<16 hex>" (daily)
  status: "pending" | "accepted" | "rejected" | "stale";
  origin: "owner" | "daily";
  kind: "fact" | "preference" | "note" | "person" | "company" | "commitment";
  title: string;
  markdown: string;
  occurredOn?: string; // for a daily proposal, the day it came from
  evidence: Evidence[]; // checked again on every read
  createdAt: number;
  decidedAt?: number;
  pageId?: string; // when accepted: the Memory page written
  pageRevision?: number;
  staleReason?: string;
  rejectReason?: string;
};

type DailyStatus = {
  date: string; // YYYY-MM-DD in the owner's zone
  status: "written" | "empty" | "skipped" | "missing" | "disabled";
  journalPageId?: string;
  proposalIds: string[];
  itemCount: number;
  generatedAt?: number;
};

type Settings = { daily: boolean; timeZone: string; updatedAt?: number };
```

What `status` means for evidence:

- **`current`:** the cited version is still the live, readable one.
- **`changed`:** the source still exists but has a newer revision or a
  different content hash.
- **`withdrawn`:** recall can no longer cite the source. Any of these:
  - the source is gone or archived;
  - the source is unreadable, for example because it was removed;
  - the source is one of Omnesis's own generated documents;
  - the source is a page recall wrote.

### Queries

| Body                                                                         | Result                                    |
| ---------------------------------------------------------------------------- | ----------------------------------------- |
| `{ op: "capabilities" }`                                                     | `{ capabilities }`                        |
| `{ op: "search", text, scopes?, kind?, from?, to?, limit? }`                 | `{ hits, sources, daily? }`               |
| `{ op: "evidence", refs }` (1–20)                                            | `{ evidence }`, in the same order as refs |
| `{ op: "proposals", status?, id?, pageId?, limit? }` (default 50, up to 200) | `{ proposals, daily? }`, newest first     |
| `{ op: "daily", date? }`                                                     | `{ daily }`                               |
| `{ op: "settings" }`                                                         | `{ settings }`                            |

A proposal the owner has not accepted that cites a `withdrawn` source is left
out of `proposals`: its title and text restate that source, and a withdrawn
source is never shown again. Accepting it still returns 409. An accepted
proposal stays listed; its text is the owner's own Memory page now.

`id` and `pageId` make it an exact lookup: only the proposal with that id,
or the one accepted into that Memory page (both together must match the same
proposal), however old. This is how the portal finds where a memory came
from without listing other proposals. An exact lookup never runs the daily
journal and answers without `daily`.

#### `search`

- **`text`:** 1–200 characters, with at least one letter or digit.
- **`scopes`:** any of `memory`, `journal` and `sources`. Default: all three.
- **`limit`:** 1–50. Default: 20.
- **`kind`:** limits results to authored records of that kind. The sources
  scope is then `skipped`.
- **`from` / `to`:** inclusive days. They filter on a page's `occurredOn`
  (else its creation date), or a document's creation day in the owner's zone.
- **Ranking:** each scope is ranked separately, then the lists are fused by
  reciprocal rank. Archived pages never appear.
- **Daily recaps are not searched.** A recap restates the day's sources, and
  one of them may since have been removed or archived; the sources
  themselves are searched instead, each checked as it is read.
- **`sources` in the result:** a status for each scope, `ok`, `unavailable`
  or `skipped`. A corpus failure degrades to `unavailable` and never fails
  the search.

The **sources scope** searches the owner's corpus with the gateway's own
search pipeline. Every row then passes the same readability check as
`GET /documents/:id`. Omnesis's generated documents (knowledge pages, open
loops, chat transcripts) are excluded.

#### `daily`

`date` defaults to the latest completed day in the owner's zone.

### Commands

`requestId` is a UUID the client generates.

| Body                                                                         | Result                         |
| ---------------------------------------------------------------------------- | ------------------------------ |
| `{ op: "settings", requestId, daily, timeZone? }`                            | `{ settings }`                 |
| `{ op: "propose", requestId, kind, title, markdown, evidence, occurredOn? }` | `{ proposal, replayed }`       |
| `{ op: "accept", requestId, id, title?, markdown?, kind? }`                  | `{ proposal, page, replayed }` |
| `{ op: "reject", requestId, id, reason? }`                                   | `{ proposal, replayed }`       |
| `{ op: "digest", requestId, date }`                                          | `{ daily }`                    |

#### `settings`

`timeZone` must be an IANA zone. If it is left out, the stored zone stays, or
the host's zone is used.

#### `propose`

- Every cited ref must be `current` and citable. A page recall wrote is
  refused, so recall never cites itself.
- Repeating the same `requestId` with the same input replays the proposal.
- The same `requestId` with different input returns 409.

#### `accept`

- Evidence is checked again under the write lock. If any ref changed or was
  withdrawn, the proposal becomes `stale` and the call returns 409.
- A stale proposal stays stale.
- `title`, `markdown` and `kind` are optional edits made at acceptance.
- **The page written:**
  - it goes through the authored writer, in the same transaction;
  - namespace `memory`, slug `<kind>-<12 hex>`, the proposal's kind,
    `visibility: "owner"`;
  - `metadata: { origin: "recall-proposal", proposalId, evidenceCount }`.
- The authored request id is derived from the proposal, so accepting again
  returns the same page.
- Accepting a rejected proposal returns 409.

After that it is an ordinary authored page. `patch`, `archive` (forget),
`restore`, `history` and `revert` all go through `/api/authored/v1/command`.

#### `reject`

Rejecting a proposal twice replays the first rejection. Rejecting an accepted
proposal returns 409: to forget an accepted fact, archive its page.

#### `digest`

Runs the digest for one completed day now. The day must be within the last
31 days. Each day runs at most once.

Decided proposals never change, and proposals are never deleted. A database
trigger enforces both.

## The daily journal

The daily journal runs only when the owner opted in. On the first `search`, `proposals` (not an exact `id`/`pageId` lookup) or `daily` read after a local day ends,
recall digests that day. The read itself never fails because of the digest:
an error is logged and the read answers anyway.

### Steps

1. **Read the day's rows.** Recall reads these, bounded in count and in text
   per row:
   - the owner's active authored pages changed during the local day, or
     dated that day;
   - the owner's readable documents created that day.

   The window follows the owner's zone, so a DST day lasts 23 or 25 hours.
   Pages recall wrote are left out.

2. **Digest them.** The pure engine (`recall/digest.ts`, its own change, see
   `docs/authored-recall-digest.md`) turns the rows into a chronological log
   and suggested facts, preferences and commitments. Each suggestion cites the
   rows it came from.
   - The engine also gets the owner's known facts, preferences and
     commitments, so it does not suggest them again. These are never cited.
   - Suggestions come only from what the owner wrote by hand (journal and
     note pages). Documents from connected sources appear in the log but
     never become a suggestion.
   - `digest-port.ts` binds the engine; tests substitute their own there.
3. **Write one command.** The result goes to the writer as a single
   transaction:
   - **The journal page:** namespace `journal`, slug `daily-<day>`, kind
     `journal`, `occurredOn: <day>`, `visibility: "owner"`, and
     `metadata: { origin: "recall-daily", date, timeZone, itemCount }`. It is
     written as actor `owner:recall-daily`.
   - **The proposals:** each must still cite current evidence, or it is
     dropped. Proposal ids are the engine's suggestion ids, which stay the
     same across days, so a statement the owner already decided is never
     proposed again.
   - **A ledger row:** one per day, so the day never runs twice.

The page body starts with `<!-- omnesis:digest -->`. The digest never reads a
page carrying that marker, and recall never cites one.

### Day outcomes

- **`empty`:** the day had no rows. No page is written.
- **`skipped`:** the owner already has a page at `journal/daily-<day>`. Their
  page is kept and none is written.
- The owner's own journal pages use slug `YYYY-MM-DD`, so the two never
  collide.

## Agents: the `authored_recall` tool

This tool gives agents no new permission. Search is discovery: it finds pages
whose ids the caller did not know. So it needs what finding and reading need,
`list` **and** `get`, in the **same** namespace. A lone `get` (read a page by an
id you already hold) never lists the tool and never makes a namespace
searchable, and neither do `list` in one namespace and `get` in another.

- **When it is listed:**
  - only on a connection with Direct;
  - only when the owner's authored grants give the caller both `list` and
    `get` in at least one namespace. For a bound connection that has not yet
    identified its agent, this is decided from what it could do once
    identified, per namespace.
- **Every call:**
  - reads the grants again;
  - searches only active, `shared` pages in namespaces where the caller holds
    both `list` and `get`;
  - after the read, drops any hit whose namespace no longer grants both.
- **Never reachable:** owner-only pages, the owner's Omnesis sources,
  proposals, settings and the daily status.
- **Audit:** calls are recorded like every other authored tool.

Input: `{ text: string (1–200), limit?: 1–20 }`.

Result: `{ hits }`. Each hit has `ref`, `scope`, `title`, `snippet`, `score`,
`updatedAt`, `namespace`, `slug`, `kind`, `revision` and `occurredOn?`.

## Storage

One additive keyed migration, `2026-12-29-csima-authored-recall`, also run by
fresh-install schema setup. It creates three tables, all isolated from source
cursors:

- **`authored_recall_proposals`:** proposals and the evidence they cite.
  Decided rows never change and rows are never deleted. `accepted` is exactly
  when a page is set.
- **`authored_recall_digests`:** one row per digested day.
- **`authored_recall_settings`:** the owner's opt-in and time zone.

Every write is one `authored.recall.command` task on the single writer.

No read scans the corpus: a day's documents are read through the
`source_created_at` index within the day's window and a row cap, corpus search
goes through the gateway's search pipeline, and every "did recall write this
page" check is an indexed lookup.

### Restore and seeded state

Each table has an exact, reviewed restore policy
(`packages/gateway/src/restore/authority-policy.ts`):

- `authored_recall_proposals` and `authored_recall_digests` are **imported
  data**. They travel with the authored pages they name, so a restored recap
  is still known as recall's own and never cited back, and decided proposals
  stay decided (the triggers come back with the trusted schema).
- `authored_recall_settings` is **kept from the destination**. The daily opt-in
  belongs to the installation; a backup never turns it on.

None of the three is ever copied into a seeded-state artifact: they are in its
forbidden list (`scripts/seeded-state/artifact.mjs`) with the authored pages
they point into.
