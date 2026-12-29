# Authored pages: the portal Decisions editor (fork module)

The **Decisions** page is the owner's editor for authored pages (see
`docs/authored-pages.md` for the store and `docs/authored-access.md` for the
routes). It lives under `packages/gateway/portal/js/views/authored/` and only
talks to the two owner routes, `POST /api/authored/v1/query` and
`POST /api/authored/v1/command`, with the signed-in portal session. It adds no
gateway route, table or setting of its own.

The navigation no longer has a **Decisions** item. **Memory** and **Journal**
(`docs/authored-memory.md`) are now the everyday pages, and this editor is
reached through **Memory → All records (advanced)** or a record's **Open in
the full editor**. Every `/portal/authored` link still opens it, and it still
shows every record with its namespace and slug.

## Feature toggle

The editor follows the authored module and is **off by default**.

- Start the gateway with `OMNESIS_AUTHORED=1` (exactly `1`; read once at boot).
  Restart the gateway to turn it on or off.
- On load, the portal sends one `{ "op": "capabilities" }` query, which the
  gateway answers without reading any record. Only a 200 with a
  `capabilities` object carrying an integer `version` adds **Memory** to
  the navigation and opens this editor. Any other answer
  (the route not mounted, 401/403, a network error) keeps the page hidden.
- Only an admin portal session can use it. Bearer tokens and agents cannot
  reach the owner routes; agents use the `authored_*` MCP tools and the grants
  file instead (`docs/authored-access.md`).
- Turning the module off hides the page again. Nothing is deleted; the tables
  and every revision stay.

## Operator instructions

| Action              | Where                                     | What is sent                                                    |
| ------------------- | ----------------------------------------- | --------------------------------------------------------------- |
| Open the list       | **Memory** → **All records (advanced)**   | `query list`                                                    |
| Create              | **New decision** (`/portal/authored/new`) | `command create` with namespace, slug, title, Markdown, reason  |
| Read                | click a record (`/portal/authored/<id>`)  | `query get`                                                     |
| Edit                | **Edit**, then **Save** (Ctrl+S / ⌘S)     | `command patch` with `expectedRevision` = the revision you read |
| History and compare | **History** tab, pick two revisions       | `query history`; the line diff is computed in the browser       |
| Roll back           | **History** → **Bring back this version** | `command revert` with `targetRevision` and `expectedRevision`   |
| Archive / restore   | **Archive** / **Restore from archive**    | `command archive` / `command restore`                           |

- **Namespace and slug are permanent.** They are fixed at creation
  (lowercase letters, digits and hyphens, at most 80 characters). Title and
  Markdown can change; the editor enforces the server limits (title 200,
  Markdown 65,536, reason 500) before sending.
- **Conflicts never overwrite.** Every save names the revision it started
  from. If someone (another tab, an agent with a grant) saved in the meantime,
  the gateway answers `AUTHORED_CONFLICT`; the editor keeps your draft and
  shows a line diff against the current text. You can save over it on purpose
  (**Save my draft over revision N**, a new patch based on the current
  revision) or drop it (**Discard my draft**).
- **Retries are safe.** A save whose answer was lost is resent with the same
  `requestId`; the gateway replays the original revision instead of applying
  the change twice, and the editor says so.
- **History is immutable.** Revert, archive and restore each add a revision.
  Nothing in the editor deletes a revision or a record. Archived records leave
  the active list (**Show archived** brings them back into view) and must be
  restored before they can be edited or rolled back.
- **Who saved a revision is owner-only.** The History tab shows, under the
  selected revision, who saved it (**Saved by**: `owner`, or the agent's
  `mcp:…` actor id) and the reason given with it, as plain text. Only the
  owner's history query carries `actorId` and `reason`; `get`, `list` and
  every `authored_*` MCP tool return the bare page snapshot.

## Synthetic demo: a decision with revisions and a rollback

Use the synthetic demo gateway, never a live install. All content below is
invented.

```sh
OMNESIS_AUTHORED=1 scripts/start-demo-gateway.sh start
# open the one-click portal URL it prints
```

1. **Create.** Decisions → New decision. Namespace `household`, slug
   `quiet-hours`, title `Quiet hours`, text `No calls after 21:00.`, reason
   `first draft`. Saved as **revision 1**.
2. **Edit.** Edit → change the text to `No calls after 21:30 on weekdays.` →
   Save. Saved as **revision 2** (`expectedRevision: 1`).
3. **Edit again.** Change the title to `Quiet hours (weekdays)` → Save.
   **Revision 3**.
4. **See a conflict.** Open the record in a second tab, save a change there
   (revision 4), then save a different change in the first tab. The first tab
   reports that revision 4 was saved while you were editing, keeps your draft
   and offers **Compare with my draft**. Choose **Discard my draft**.
5. **Compare.** History → select revisions 1 and 4. The compare view shows the
   title change and the added and removed lines.
6. **Roll back.** History → revision 1 → **Bring back this version**, with
   the reason `back to the original`. The gateway writes
   **revision 5** with revision 1's title and text (the store records it as
   reverted from revision 1);
   revisions 2–4 stay in the history, and revision 5 shows **Saved by**
   `owner` and **Reason** `back to the original`.
7. **Archive and restore.** Archive → the record leaves the active list
   (revision 6). Show archived → open it → Restore from archive (revision 7).

Stop the demo with `scripts/start-demo-gateway.sh stop`.

## Tests

All synthetic; none contacts a model or a production service.

- `npx vitest run packages/gateway/portal/js/views/authored packages/gateway/portal/js/lib/router-authored.test.ts`
  — the API client (status and code mapping, probe), the pure model
  (validation, slug suggestion, line diff) and the routes.
- `npx playwright test e2e/authored-editor.spec.ts` — the editor against an
  in-memory fake of the owner routes: hidden when the probe fails, create,
  edit, conflict, compare, revert, archive and restore.
- `npx vitest run packages/gateway/portal/js/i18n` — catalog parity for the
  `authored` catalogs in every language.
- `npm run test:e2e -- packages/collector/src/e2e/authored-owner.e2e.test.ts`
  — the real owner routes on an isolated gateway.
