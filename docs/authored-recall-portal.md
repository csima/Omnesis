# Recall in the portal: search, suggested memories and the daily recap (fork module)

Four panels let the owner work with **recall** from the Memory and Journal
pages: one search across Memory, Journal and sources, a review list of
suggested memories with their evidence, where an accepted memory came from,
and an opt-in recap of each finished day. They live in
`packages/gateway/portal/js/views/memory/recall*.js` with styles in
`packages/gateway/portal/css/recall.css` and the `recall.*` catalogs in
`packages/gateway/portal/js/i18n/<language>/recall.js`.

The panels only talk to the two recall owner routes,
`POST /api/authored/v1/recall/query` and `POST /api/authored/v1/recall/command`,
with the signed-in portal session and its CSRF token. They add no gateway
route, table or setting of their own, and give agents no new permission.

## Feature toggle

Recall is **off by default**, and every panel is hidden until the gateway
says it is on.

- The gateway needs `OMNESIS_AUTHORED=1` **and** `OMNESIS_AUTHORED_RECALL=1`
  at boot. Restart it to turn recall on or off.
- The first panel that mounts sends one `{ "op": "capabilities" }` query and
  the answer is shared by the others. Only a 200 with a `capabilities` object
  carrying an integer `version` shows anything. Any other answer (the routes
  not mounted, 401/403, a network error, a body the portal does not
  understand) renders nothing. A failed probe is not cached, so the next page
  open asks again.
- Each control appears only when the gateway lists its operation:
  suggesting needs `propose`, accepting `accept`, the recap `daily` and
  `settings`, writing a missing recap `digest`, checking a version
  `evidence`. Scopes and kinds come from the capability answer too.
- The **daily recap is a second opt-in**, stored by the gateway: until the
  owner presses **Turn on** in a Journal day, no recap is read or written.
  Turning it on sends the browser's IANA time zone.

## Panels and slots

The Memory and Journal pages expose named slots (`registerMemorySlot` in
`views/memory/slots.js`). The recall module does not import them; both
pages import `views/memory/panels.js`, which installs it once, whichever
page loads first:

```js
import { installRecallPanels } from "./recall.js";
import { registerMemorySlot } from "./slots.js";
installRecallPanels(registerMemorySlot); // returns a function that removes all four
```

| Slot                 | Panel                    | Props it reads                                 |
| -------------------- | ------------------------ | ---------------------------------------------- |
| `memory.search`      | `RecallSearchPanel`      | `onOpen(id)` (optional)                        |
| `memory.suggestions` | `RecallSuggestionsPanel` | `onChanged()`, `onOpen(id)` (optional)         |
| `memory.record`      | `RecallRecordPanel`      | `page` (an authored page)                      |
| `journal.daily`      | `RecallDailyPanel`       | `day` (`YYYY-MM-DD`), `entries`, `onChanged()` |

The `features` prop the slots pass is ignored; the panels read recall's own
capabilities. The daily panel reads `entries` only to tell whether the day
already shows a recap the gateway wrote while answering; if not, it calls
`onChanged()` once so the Journal shows it.

## What the owner can do

| Action                   | Where                                                           | What is sent                                                                                                          |
| ------------------------ | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Search                   | Memory → search box (searches as you type)                      | `query search` with `text`, the chosen `scopes`, `limit`                                                              |
| See if a result holds    | select a result                                                 | `query evidence` with that result's ref                                                                               |
| Suggest a memory         | selected result → **Suggest as memory**                         | `command propose` with kind, title, text and the result as evidence                                                   |
| Review suggestions       | Memory → **Suggestions** (refreshed every minute while visible) | `query proposals`                                                                                                     |
| Accept                   | a suggestion → **Accept…** → **Accept**                         | `command accept` (title and kind may be changed first)                                                                |
| Reject or dismiss        | a suggestion → **Reject…** / **Dismiss…**                       | `command reject` with an optional reason (500 characters)                                                             |
| Where a memory came from | an accepted memory's page                                       | `query proposals` (accepted) with the proposal id the page names and the page id, then `query evidence` with its refs |
| Daily recap on / off     | a Journal day → **Turn on** / **Turn off**                      | `command settings` with `daily` and `timeZone`                                                                        |
| Recap of a finished day  | open a Journal day (recap on)                                   | `query daily`; if the day has none yet, `command digest` once                                                         |

- **Nothing is written without the owner.** A suggestion becomes a memory
  only through **Accept**; rejecting adds nothing to Memory. Evidence checks
  and the lookup of where a memory came from only read. Search, the
  suggestions list and the recap status also only read until the owner turns
  the daily recap on; after that, the first of them after a day ends writes
  that finished day's recap (a Journal entry and its suggestions) once.
- **Evidence is checked again, not trusted.** Each piece of evidence shows
  `✓ Unchanged`, `! Changed since` or `× No longer available` (a sign and a
  word, never colour alone). A pending suggestion with moved evidence cannot
  be accepted and says why; one the gateway marked **stale** can only be
  dismissed. A result recall wrote itself (a daily recap) cannot back a
  suggestion.
- **Conflicts never overwrite.** If the evidence changed between reading and
  accepting, the gateway answers 409; the panel writes nothing, reloads the
  list and says the suggestion was marked out of date.
- **Retries are safe.** A suggest, accept, reject or settings save whose
  answer was lost is resent with the same `requestId`, so the gateway replays
  it instead of applying it twice.
- **The recap is written once per day, on demand.** Opening a finished day
  in the last 31 days without a recap writes it once. A failed write is not
  repeated on its own; **Try again** does. Today (in the recap's time zone)
  and older days are explained instead of requested.

## Private data on screen

- **Only the newest answer is shown.** Each panel aborts the request it
  replaces and ignores any answer that is not the latest, so typing quickly,
  switching days or selecting another result never shows an older answer.
- **A failed read clears what was there.** A failed search shows no earlier
  results, a failed reload of suggestions empties the list, and a new day
  never shows the previous day's recap; each offers **Try again**.
- **Domain text is text.** Titles, snippets, suggestion text, evidence titles
  and reasons are rendered as text nodes (with line breaks kept), never as
  HTML. A suggestion whose text only repeats its title shows the title once.
- **Nothing is stored in the browser.** The panels keep no local storage,
  and links go to `/portal/memory/<id>`, `/portal/journal/<day>` and
  `/portal/doc/<id>`.

## Accessibility and layout

The search is a `role="search"` form with labelled scope checkboxes; results
are buttons with `aria-expanded` / `aria-controls`; the list is
`aria-busy` while loading; outcomes are announced through a polite status
region; failures are `role="alert"`; a disabled **Accept…** is described by
the note that says why. Below 720px the forms stack into one column. All
colours come from the shell's tokens.

## Tests

All synthetic (fictional people and `example.com` data); none contacts a
model or a production service.

- `npx vitest run packages/gateway/portal/js/views/memory` — the client
  (CSRF, failure kinds, validation of every answer), the pure model (refs,
  citability, grouping, draft limits, days and windows, the latest-only
  guard) and the panels in a DOM: hidden without recall, out-of-order
  answers, cleared results after a failure, evidence checks, blocked and
  stale suggestions, accept, conflict, retry with the same `requestId`,
  reject, provenance, the opt-in recap, the one-time digest, day changes and
  text-only rendering.
- `npx vitest run packages/gateway/portal/js/i18n packages/gateway/portal/js/lib/i18n.test.ts`
  — catalog parity for the `recall` catalogs in every language and the
  hardcoded-text ratchet.

The panels are portal-only (`surfaces/journeys/recall.json`): the recall
routes refuse the device tokens the phone and desktop apps sign in with.
