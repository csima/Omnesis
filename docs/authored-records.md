# Authored records and the graph (fork module)

This extends authored pages (`docs/authored-pages.md`). Every page now has a
**kind**, has a **visibility**, and can be linked to other pages by
**edges**. The endpoints, envelopes, error codes and the
`OMNESIS_AUTHORED=1` gate are unchanged. Every change is additive: a client
that ignores the new fields behaves as before, and so does an agent grant
written before this change.

## Records

New fields on `AuthoredPage`. The old fields are unchanged.

| Field        | Values                                                                                                              | Default                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `kind`       | `decision`, `fact`, `preference`, `note`, `person`, `company`, `commitment`, `journal`                              | `decision`                                                |
| `visibility` | `owner` (only the owner can see it), `shared` (agents granted the namespace can see it)                             | `shared` for a `decision`, `owner` for every other kind   |
| `occurredOn` | `YYYY-MM-DD`, a real calendar day. Present only when it is set.                                                     | **required** for `journal`, optional for every other kind |
| `metadata`   | A JSON object, at most 8,192 characters when serialized and at most 8 levels deep. Keys are canonicalized (sorted). | `{}`                                                      |

- **Immutable.** All four fields are set at `create` and never change after
  that, like `namespace` and `slug`.
  - `patch`, `archive`, `restore` and `revert` refuse them with
    `AUTHORED_INVALID`.
  - The HTTP and MCP schemas are strict, so either request returns a 400.
  - A database trigger (`authored_pages_record_immutable`) also refuses any
    `UPDATE` of these columns.
- **Rows from before this change** read as `kind: "decision"`,
  `visibility: "shared"` and `metadata: {}`. Their access is exactly as before.
- **List filters.** `list` accepts `kind` and `occurredOn` in addition to
  `namespace`. The filters are combined with AND, and archived pages are still
  included.
- **History.** Each owner history row also carries `op`: `create`, `patch`,
  `archive`, `restore`, `revert`, `link` or `unlink`. Agents never see `op`,
  `actorId` or `reason`.
- **Forget.** Forgetting a record means `archive`, which is reversible with
  `restore`. Nothing is ever deleted.

### Owner UI convention

The server enforces none of this:

- Records go in namespace `memory`, and journal entries go in `journal`.
- The client generates the slug: the date for a journal entry, and
  `<kebab-title>-<random>` for any other record.
- If the slug is taken (409), generate a new one and retry with a **new**
  `requestId`.

## Edges

An edge is a directed, dated relation from one page (the source, `id`) to
another (`toId`).

| Command  | Body                                                                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `link`   | `{ op, requestId, id, expectedRevision, toId, predicate, label?, validFrom?, validTo?, visibility?, reason? }` (`visibility` defaults to `owner`) |
| `unlink` | `{ op, requestId, id, expectedRevision, toId, predicate, validFrom?, reason? }`                                                                   |
| `graph`  | query `{ op: "graph", id, asOf? }` returns `{ edges }`                                                                                            |

- **Predicates** are an open vocabulary, normalized as follows: trim,
  lowercase, turn each run of characters outside `[a-z0-9]` into `_`, then
  strip `_` at both ends. The result must match `^[a-z][a-z0-9_]{0,63}$`. For
  example, `Works at` becomes `works_at`.
- **Labels.** `label` (1–200 characters) defaults to the predicate exactly as
  typed.
- **Dates.** `validFrom` and `validTo` are inclusive days, and either end may
  be open.
- **Revisions.** `link` and `unlink` act like edits of the source page:
  - each checks `expectedRevision`;
  - each bumps the source revision by one and writes a history row (`op`
    `link`/`unlink`, same title and body);
  - each returns `{ page, replayed, edge }`;
  - the target page does not change.
- **Unlink never deletes.** It retires the active edge with the same source,
  target, normalized predicate and `validFrom`, and records who retired it and
  under which request. A retired edge is never returned. Linking again creates
  a new edge row.
- **Duplicates are judged by what the writer may see.** An agent's `link`
  collides only with a `shared` edge or with an edge it added itself, and its
  `unlink` matches only the `shared` edge. An owner-only edge the agent cannot
  see never changes the answer: the same link succeeds, the same unlink is not
  found. The owner sees every edge, so the owner's `link` collides with any
  active edge with that key. When the owner unlinks a key that has several
  active edges (for example, an owner-only edge an agent added without knowing
  the owner kept the same one), the oldest is retired and a second `unlink`
  retires the next.
- **Refusals:**

  | Case                                                                      | Result |
  | ------------------------------------------------------------------------- | ------ |
  | A self edge                                                               | 400    |
  | `validFrom` after `validTo`, an invalid date, or an unusable predicate    | 400    |
  | `label` or `validTo` on `unlink`                                          | 400    |
  | A duplicate active edge the writer may see (same key; see above)          | 409    |
  | An archived source or target on `link`, or an archived source on `unlink` | 409    |
  | A missing or invisible target                                             | 404    |
  | Nothing to unlink                                                         | 404    |

- **Graph output.** The graph returns one row per active edge that touches
  `id`, in both directions:

  ```
  { id, fromId, toId, predicate, label, validFrom?, validTo?, visibility,
    direction: "out" | "in", peer: { id, namespace, slug, title, kind, visibility },
    createdAt, updatedAt, actorId?, provenance? }
  ```

  - Rows are sorted by direction (outgoing first), then predicate, then peer
    title, then id. At most 1,000 rows are returned.
  - With `asOf`, only edges valid on that day are returned.
  - `actorId` and `provenance` (`{op, actorId, requestId, sourceRevision,
reason?}`) are returned **only to the owner**.

- **Archived pages hide their edges.** The graph of an archived page is
  `{ edges: [] }`, and an edge whose other end is archived is omitted.
  Archiving does not retire edges, so a `restore` brings them back.
- **Revert** restores only the title and body. It never touches edges or the
  immutable fields.

## Who sees what (fail closed)

- The owner (portal) sees every page and every edge that is not retired.
- An agent (an MCP actor from `authored-grants.json`) sees:
  - **a page** only when it is in a namespace granted for that operation
    **and** `visibility` is `shared`. An `owner` page is `AUTHORED_NOT_FOUND`
    for get, history, graph and every write, whether it is the source or the
    target of a link. It is left out of list. The response is the same as for
    a page that does not exist.
  - **an edge** only when the edge is `shared`, both ends are `shared`, both
    ends are unarchived, and both ends are in namespaces granted `graph`.
    Hidden edges are dropped without a trace: no count and no ids. The store
    filters them, and the MCP layer filters them again.
- An agent may create a record that defaults to `owner` visibility (it needs
  `create` in that namespace). The result is a **receipt only**
  (`{id, namespace, revision, archived}`). A retry with the same `requestId`
  replays that receipt. The agent cannot read or edit the record afterwards.
- For `link` and `unlink`, the writer checks the grant again under the write
  lock for **both** the source namespace and the target namespace. If the
  grant no longer allows it, the write fails with `AUTHORED_ACCESS_CHANGED`
  and nothing is written. The store also checks the target namespace itself.
- The new grant operations are `graph` (read), `link` and `unlink` (write).
  They are opt-in: a grants file written before this change has none of them,
  so `authored_graph`, `authored_link` and `authored_unlink` are not offered
  until the owner lists the operations.

## Agent flows over MCP

These use the existing tools, plus the graph tools where they are granted.

| Flow               | Call                                                                                                                                                                                                                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Remember**       | `authored_create { requestId, namespace: "memory", slug, title, markdown, kind: "fact" \| "preference" \| "note" \| "person" \| "company" \| "commitment", metadata? }`. Private by default, so it returns a receipt. Add `visibility: "shared"` to be able to read it back.                                                                        |
| **Forget**         | `authored_archive { requestId, id, expectedRevision }` (reversible with `authored_restore`). It works only on a record the agent can see (shared, in a granted namespace).                                                                                                                                                                          |
| **Append journal** | `authored_create { requestId, namespace: "journal", kind: "journal", occurredOn: "YYYY-MM-DD", slug: "<date>-<suffix>", title, markdown }`. Or, for a shared journal page the agent can see, `authored_patch { requestId, id, expectedRevision, markdown: <old + new> }`. Find the day's page with `authored_list { kind: "journal", occurredOn }`. |
| **Relate**         | `authored_link { requestId, id, expectedRevision, toId, predicate, visibility: "shared" }`, then `authored_graph { id }`. An edge made without `visibility: "shared"` is invisible to agents, including the one that made it.                                                                                                                       |

For example, a grant that allows remember, forget and journal:

```json
{
  "id": "assistant-memory",
  "principalId": "<connection>",
  "namespaces": ["memory", "journal"],
  "operations": ["list", "get", "create", "patch", "archive", "restore"]
}
```

## Storage

The keyed migration `2026-12-28-csima-authored-records` is additive, idempotent
and leaves cursors alone. `runSchemaSetup` calls the same function, so fresh
installs and upgraded installs converge.

- `authored_pages` gains:
  - `kind`: shape-checked to `[a-z]{1,32}` in SQL and against the list in
    code, so a future kind needs no table rebuild;
  - `visibility`;
  - `occurred_on`: checked with `date(x) IS x`;
  - `metadata`: must be a JSON object;
  - the index `idx_authored_pages_kind(kind, occurred_on)`;
  - the immutability trigger.
- `authored_edges` (the table from `2026-12-28-csima-authored-graph`) gains
  `retired_actor_id` and `retired_request_id`, unique per actor while they are
  set.
- `idx_authored_edges_active` is replaced once, under the same name and with
  the same leading columns, so that one active edge is unique per source,
  predicate, target, start day and audience: a `shared` edge once, an `owner`
  edge once per actor that added it.
- The digest of a command that uses none of the new fields is byte-identical
  to before, so receipts written before the upgrade still replay.

## Known limits

- Graph is one hop and returns at most 1,000 edges. There is no traversal and
  no pagination.
- `unlink` is refused while the source page is archived (restore it first).
  It is allowed when only the target is archived.
- `revert` does not undo `link`/`unlink`. To undo an edge change, issue the
  opposite edge command.
- Visibility is fixed at create. To share an `owner` record, create a shared
  copy and archive the original.
- An owner-only `link` or `unlink` still advances the source page's revision.
  An agent that reads a shared source page can see that the revision moved
  with the same title and body (it is never told the `op`), and an
  `expectedRevision` it read before is then stale.
