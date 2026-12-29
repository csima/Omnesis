# Authored recall: daily digest engine (fork module)

`packages/gateway/src/authored/recall/digest.ts` turns one day's already
authorized items into a daily log and a short list of memory suggestions for
the owner to review. It is a pure function: no I/O, no clock, no randomness,
no gateway imports. Nothing calls it yet; the recall service that will is a
separate change and owns HTTP, storage, authorization, the timezone and the
proposals it writes. It inherits the `OMNESIS_AUTHORED=1` gate from that caller.

## Contract

```ts
buildDay(day: string, items: readonly RecallItem[], options?: { extractKinds?: readonly string[] }): {
  day: string;
  entries: { id; title; summary; timestamp; source }[];
  suggestions: { id; title; markdown; kind: "fact" | "preference" | "commitment"; evidence: string[] }[];
};
interface RecallItem { id: string; title: string; text: string; timestamp: number; source: string; kind?: string }
```

- The caller filters items to the requested day in the owner's timezone,
  authorizes and bounds them. `id` is a stable scoped reference, returned
  verbatim as the entry id and as suggestion evidence.
- `day` must be a real `YYYY-MM-DD` date and options must be well formed,
  otherwise `AUTHORED_INVALID` is thrown. Malformed items are skipped.
- The same input in any order gives the same output.

## Daily log

One entry per item, chronological, deduplicated by id and then by normalized
title and text (the earliest copy wins). The summary is Markdown reduced to
plain text with code blocks, HTML, headings, link targets and secret-like
sentences removed, bounded to 280 characters. At most 200 entries; when there
are more, hand-written kinds (journal, note, fact, preference, commitment,
decision, person, company) are kept first.

## Suggestions

Extracted only from items whose kind is in `extractKinds` (default `journal`
and `note`), because a first-person sentence in someone else's message is not
the owner's. A sentence becomes a suggestion only when it is explicit:

| Kind       | Examples                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------- |
| commitment | `I will … / I'll … / We agreed to …`, `I need to … by Friday`, `Remind me to …`, `Todo: …`, an open `- [ ]` task |
| preference | `I prefer …`, `I'd rather …`, `I don't like …`, `I always / never …` (present tense), `Please always …`          |
| fact       | `Remember that …`, `Note to self: …`, `I live in / work at …`, `My manager / birthday / team … is …`             |

Never suggested: questions, hedges and conditionals (`maybe`, `I think`, `if`),
quoted lines and quoted speech, finished tasks, code, headings, moods, vague
promises (`We will see`), sentences with secret-like text (passwords, codes,
tokens, card or identity numbers) and sensitive topics (health, money, legal).
A suggestion's `markdown` is the statement alone (its `title` is the same
statement, shortened to 120 characters when longer). What it rests on is only
in `evidence`: no id, item title or link is written into the text, so no
internal reference reaches what the owner reads or keeps.
Identical statements merge and cite every original id (at most 5). A statement
already present in a passed `fact`, `preference` or `commitment` item is not
suggested again. Suggestion ids are `digest:<kind>:<hash>` of the normalized
statement, so a rerun or a later day yields the same id and the caller can skip
proposals the owner already accepted or dismissed. At most 20 suggestions, 5 per
item.

## Exclusions

- **Self-citation.** Items with source `digest`, kind `digest`, an id starting
  with `digest:` or text containing `<!-- omnesis:digest -->` are ignored. The
  caller tags the generated daily journal with one of these.
- **Sensitive sources.** Items whose source or kind names health, medical,
  finance, banking, payments, passwords, vaults, credentials, secrets, legal,
  tax or therapy, and items titled like verification codes, password resets or
  bank statements, are left out of both the log and the suggestions.
