# Authored pages: the portal Memory and Journal pages (fork module)

**Memory** and **Journal** are the owner's everyday pages for authored records.
They replace the **Decisions** navigation item. The full editor is still
reachable at `/portal/authored` (see `docs/authored-editor.md`), and every old
link to it still works. Both pages live under
`packages/gateway/portal/js/views/memory/` and use only the two owner routes,
`POST /api/authored/v1/query` and `POST /api/authored/v1/command`, with the
signed-in portal session. They add no gateway route, table, setting or agent
permission.

## What the owner sees

| Page    | Address                                         | What it is for                                                                                                                                                                 |
| ------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Memory  | `/portal/memory`                                | A quick-add form (choose a kind, write a line, optional details) above a list you can search and filter by kind. A **Forgotten** chip shows archived records.                  |
| Memory  | `/portal/memory/<id>`                           | One record: **Edit**, **Forget** (archive) or **Restore**, the **History** tab (compare and bring back), **Related** items, and **Open in the full editor**.                   |
| Journal | `/portal/journal`, `/portal/journal/YYYY-MM-DD` | One day of the diary, with a quick-append box (Ctrl/⌘+Enter adds the entry), previous/next/today buttons, a date jump, links to the nearest days with entries, and a timeline. |

The portal chooses each record's namespace and slug, so routine use never shows
them:

- Memories go in `memory`, with a slug made from the title plus a random
  suffix.
- Journal entries go in `journal`, with the day plus a random suffix.

If the slug is taken (409), the next attempt picks another one. A retry after
a lost answer resends the same command with the same `requestId`, so the
gateway replays it instead of saving twice.

New typed records are created with `visibility: "owner"`. **More options →
Share with connected agents** sends `"shared"` instead. The setting cannot be
changed later, and the form says so.

**Forget** archives the record, keeping every revision; **Restore** undoes it.
Nothing on these pages deletes a record, a revision or a link.

## What the gateway must offer (fail closed)

On load the portal sends one `{ "op": "capabilities" }` query. The result
decides what appears:

| Capability answer                                       | Memory                                                                          | Journal                                  | Related items                                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------- |
| No answer, an error, or no integer `version`            | hidden                                                                          | hidden                                   | hidden                                                                      |
| `version` only, or `kinds: ["decision"]` (PR04 gateway) | shown; every new memory is a decision, sent with exactly the PR04 create fields | hidden                                   | hidden                                                                      |
| `kinds` lists any other known kind                      | shown with those kinds                                                          | shown only if `kinds` includes `journal` | shown only if `query` has `graph` **and** `command` has `link` and `unlink` |

- Unknown kinds in `kinds` are ignored. A record whose kind the portal does
  not know is labelled **Other**; the portal never guesses a kind.
- Only an admin portal session reaches the owner routes, so these pages are
  owner-only. Agents keep using the `authored_*` MCP tools under their grants
  (`docs/authored-access.md`).

## Requests sent

| Action          | Request                                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------------------- |
| Memory list     | `query list`. Journal entries are left out of the list.                                                        |
| Journal         | `query list` with `kind: "journal"`, grouped by `occurredOn` in the browser                                    |
| Quick add       | `command create`: `namespace`, `slug`, `title`, `markdown`, plus `kind`, `visibility`, `occurredOn` when typed |
| Journal append  | `command create` with `kind: "journal"` and `occurredOn` set to the day shown                                  |
| Edit, History   | The full editor's `patch`, `history` and `revert`, reused with Memory wording and no namespace or slug fields  |
| Forget, Restore | `command archive` and `command restore` with `expectedRevision`                                                |
| Related list    | `query graph` with `id`. Edges with a malformed shape are dropped.                                             |
| Add related     | `command link`: `id`, `expectedRevision`, `toId`, `predicate`, optional `label`, `validFrom`, `validTo`        |
| Remove related  | `command unlink`, sent from the edge's source record at that record's current revision                         |

For **Add related**, `predicate` is one of the common relationships, or a
custom one normalised to lowercase `a–z0-9_`.

A 409 on link or unlink can mean the link already exists, a record is
archived, or a revision changed. When that happens, the page reloads the list
and says what happened. A 404 means the other record is gone.

## Mount points for later panels

`views/memory/slots.js` exports `MEMORY_SLOTS` and `registerMemorySlot(name,
component)`. `registerMemorySlot` returns a function that unregisters the panel.

| Slot                 | Where                       | Props                                                     |
| -------------------- | --------------------------- | --------------------------------------------------------- |
| `memory.search`      | above the Memory list       | `features`, `onOpen(id)`                                  |
| `memory.suggestions` | above the Memory list       | `features`, `onChanged()`, `onOpen(id)`                   |
| `memory.record`      | under one record's text     | `page`, `features`, `onChanged()`, `onOpen(id)`           |
| `journal.daily`      | at the top of a Journal day | `day`, `entries`, `features`, `onChanged()`, `onOpen(id)` |

- `onOpen(id)` opens that authored record's page.
- A slot renders nothing until a panel registers.
- If a panel throws, it is dropped without breaking the page.
- Registering grants nothing. A panel calls the gateway itself, under the
  owner's session.

## Tests

All tests use synthetic data. None contacts a model or a production service.

- `npm run test:unit:vitest -- packages/gateway/portal/js/views/memory packages/gateway/portal/js/views/authored packages/gateway/portal/js/lib/router-memory.test.ts`
  covers:
  - capability gating;
  - create, link and unlink commands;
  - day helpers;
  - slots;
  - the API client's graph, link and capabilities handling;
  - the routes;
  - render tests for both pages.
- `npx playwright test e2e/memory-journal.spec.ts` runs both pages against an
  in-memory fake of the typed contract. It also saves desktop and mobile
  screenshots to the test's output folder. `e2e/authored-editor.spec.ts`
  checks that the full editor is still reached from Memory.
- `npx vitest run packages/gateway/portal/js/i18n` checks that every language
  has the same `memory` keys.
