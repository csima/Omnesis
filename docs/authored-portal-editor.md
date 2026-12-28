# Decisions: the portal editor for authored records

The portal's **Decisions** page lets the owner write, edit, archive, restore, and revert authored records: decisions, rules, and lasting preferences that Omnesis reads as written. Every change is a new revision; nothing is overwritten or deleted.

The page is opt-in. It appears only when the gateway serves the authored module, which it does only when booted with `OMNESIS_AUTHORED=1` (default off). With the module off, the portal shows no nav item, and `/portal/authored` falls back to the portal's normal unknown-page handling.

## Turning it on and off

1. Start the gateway with `OMNESIS_AUTHORED=1` in its environment. The module is fixed at boot, so changing it needs a gateway restart.
2. Sign in to the portal as the owner. After sign-in the portal makes one read-only probe, `POST /api/authored/v1/query` with `{"op":"list"}`. Only a 200 whose body has a `pages` array shows **Decisions** in the sidebar. Anything else keeps it hidden, including a 404 from an unmounted route, a 403, a network failure, or a malformed body.
3. To turn it off, restart the gateway without the variable and reload the portal. Records stay in the gateway's store, and the editor never deletes any.

The probe runs once per portal load. If the gateway starts or stops serving the module while a tab is open, reload the tab.

## What the editor does

| Action                             | Where                             | Request                                                                                |
| ---------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------- |
| List (active, optionally archived) | Decisions                         | query `list`; archived records are filtered client-side                                |
| Create                             | New decision                      | command `create` with `namespace`, `slug`, `title`, `markdown`, optional `reason`      |
| Read                               | a record                          | query `get`                                                                            |
| Edit                               | Edit on a record                  | command `patch` with only the changed `title`/`markdown` and `expectedRevision`        |
| Archive / restore                  | record header                     | command `archive` / `restore` with `expectedRevision`                                  |
| History and comparison             | History tab                       | query `history` (newest first); line comparison is computed in the browser             |
| Revert                             | History → Bring back this version | command `revert` with `targetRevision` and `expectedRevision`; saved as a new revision |

Namespace and slug are fixed once a record exists. The slug is suggested from the title until the owner edits it. Field rules match the gateway's own: namespace and slug are lowercase letters, digits, and hyphens, start with a letter or digit, and are at most 80 characters; the title is 1–200 characters; the text is 1–65,536 characters. The gateway still validates everything, and when it refuses, its message is shown as detail.

### Stale edits

Every write except create names the revision the owner started from (`expectedRevision`). If someone else saved in the meantime (another tab, another device, an agent), the gateway answers `409 AUTHORED_CONFLICT`, and the editor:

- keeps the draft exactly as typed and overwrites nothing;
- fetches the newest revision and says which revision was saved and when;
- offers **Compare with my draft** (a line comparison), **Save my draft over revision N** (a fresh `patch` against N), or **Discard my draft**;
- refuses to save over a record that has since been archived.

While a draft is open, the editor also checks the head every 20 seconds and warns early when it moves. A stale archive, restore, or revert changes nothing and reloads the record.

A `409` on create is shown as "this namespace already has a decision with that slug".

### Retries

Each command carries a fresh `requestId` (UUID). When a save fails with a network or server error, the draft is kept, and saving again resends the same `requestId` with the same body, so the gateway applies it at most once. A `replayed: true` answer says so. Any edit to the draft, or any other outcome, starts a new `requestId`.

### Keyboard and screen readers

- **Ctrl+S** / **⌘S** saves in the create form and the editor. **Escape** cancels editing, with a confirmation if the draft has changed.
- Leaving a page with an unsaved draft asks first (in-app navigation and browser unload).
- On a failed submit, focus moves to the first field with a problem; each field has its own error text tied to it with `aria-describedby`.
- In History, the revision list uses a roving tab stop: **↑**/**↓** move between revisions, **Home**/**End** jump to the newest and oldest. The selected revision is `aria-pressed`.
- Results and errors appear in a visible banner and are also announced through a polite live region. The conflict panel takes focus when it appears.
- Write and Preview are toggle buttons (`aria-pressed`). The preview uses the portal's existing Markdown renderer.

## Auth and HTTP contract

The editor uses only the two versioned endpoints, through the portal's `apiFetch`:

- `POST /api/authored/v1/query`: `{op: "get"|"history"|"list", id?, namespace?}` → `{page}` or `{pages}`
- `POST /api/authored/v1/command`: `{op: "create"|"patch"|"archive"|"restore"|"revert", requestId, id?, namespace?, slug?, title?, markdown?, expectedRevision?, targetRevision?, reason?}` → `{page, replayed}`

The requests are same-origin and use the owner's portal session cookie (`credentials: "same-origin"`). As with every unsafe portal request, each carries the `X-Omnesis-CSRF` header. The editor holds no token of its own and calls no other route. Errors are classified by the public code (`AUTHORED_CONFLICT`, `AUTHORED_INVALID`, `AUTHORED_NOT_FOUND`, `AUTHORED_FORBIDDEN`), whether it arrives in the `code` field or in the message. The HTTP status is the fallback. A `403` reads as "this session can't change decisions".

## Code and tests

- UI: `packages/gateway/portal/js/views/authored/` (`authored.js` view, `api.js` client, `model.js` pure helpers), styles in `packages/gateway/portal/css/authored.css`, strings in `packages/gateway/portal/js/i18n/<locale>/authored.js` for all ten locales.
- Wiring: the `authored` route in `js/lib/router.js`, labels in `js/lib/navigation.js`, and the lazy view, probe, and gated nav item in `js/app.js`.
- Unit tests (vitest): `views/authored/api.test.ts` (exact request bodies, error classification, probe), `views/authored/model.test.ts` (validation, slug suggestion, diff, retry intent), `lib/router-authored.test.ts` (routes and labels).
- Browser tests (Playwright): `e2e/authored-editor.spec.ts`. One test checks that the default test gateway, booted without the module, shows no Decisions page. The others stub the two endpoints with an in-memory fake of the contract: revisions, `requestId` replay, 409 on a stale `expectedRevision` or a duplicate slug, and simulated outside edits. Through that fake they drive create (keyboard, Ctrl+S), edit, a lost save and its retry, the stale-edit conflict, history keyboard navigation and comparison, revert, and archive and restore. All data is fictional.

Run them with:

```sh
npx vitest run packages/gateway/portal/js/views/authored packages/gateway/portal/js/lib/router-authored.test.ts
npx playwright test e2e/authored-editor.spec.ts
```

## Limitations

- Authored pages carry no author or reason, so History cannot show who made a revision or why. The optional reason is sent with each command for the gateway to keep.
- The browser tests stub the gateway endpoints. Once the gateway module lands on the same branch, an end-to-end run against a gateway booted with `OMNESIS_AUTHORED=1` should replace the stub for at least the happy path.
- A `409` on create is assumed to mean a duplicate slug, the only create conflict the contract defines.
- The list is filtered in the browser, which suits hundreds of records, not tens of thousands.
