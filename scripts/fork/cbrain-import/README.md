# Manifest import into authored pages

`importer.mjs` is a portable module that turns a normalized manifest into authored pages, revisions and edges. It writes only through the gateway's `applyAuthoredCommand`, in one outer transaction. It has no CLI, opens no database and makes no network calls. The caller supplies an open, offline, isolated SQLite handle and the gateway functions.

## Manifest

Two NDJSON files, UTF-8, no BOM, no blank lines.

`records.ndjson`, one object per page: `key`, `namespace`, `slug`, `kind`, `title`, `markdown`, `metadata`, `createdAt`, `updatedAt` (epoch milliseconds), `archived`, `versions` and optional `occurredOn`. `metadata.origin` must equal the `origin` option (default `cbrain`) and `metadata.sourceKey` must equal `key`. Each `versions` entry is `{ key, title, markdown, at }`, oldest first. Record `key` values are your stable source IDs.

`edges.ndjson`, one object per link: `key`, `from`, `to` (record keys), `predicate`, `label`, `at`, and optional `validFrom` and `validTo`.

`fixtures.mjs` builds a small synthetic manifest that shows every shape, including duplicate and no-op versions, backwards timestamps, archived pages and unicode.

## Use

```js
import { loadNdjson, buildPlan, executePlan, exportFromDb, roundtrip } from "./importer.mjs";

const deps = { applyAuthoredCommand, readAuthored, validateCommand, kinds: [...AUTHORED_KINDS] };
const plan = buildPlan(loadNdjson(records).rows, loadNdjson(edges).rows, deps, {
  importId: "my-import",
});
const rehearsal = executePlan({ db, deps, plan }); // rolls back
const done = executePlan({ db, deps, plan, commit: true });
roundtrip(exportFromDb(db, plan, done.map), plan);
```

Use a staged copy of the database while no gateway has it open. The caller selects and opens it, including any key handling, and keeps that code out of this module.

- **Order of work.** Rehearse first. A rehearsal runs everything, verifies it, then rolls back and returns the same stats and map.
- **History.** Each record becomes one revision per distinct state, oldest first, with the original timestamps. Repeated identical states collapse, and a timestamp that would run backwards is clamped. Both are counted in `stats`.
- **Record IDs.** `done.map` links each source `key` (and each version `key`) to the new page ID and revision, and each edge `key` to its edge ID. Save it with owner-only permissions. `rebuildMap(db, plan)` recreates it from the receipts alone.
- **Replay.** Request IDs derive from `importId` and the manifest key, so a rerun replays every step as a no-op and returns the same map. Changing the content of an already-imported step is refused.
- **Rollback.** A failure at any step rolls back the whole transaction. To undo a committed import, restore the staged copy you took beforehand.
- **Other data.** Other rows are fingerprinted before and after, and any change fails the run. A page that already uses a record's namespace and slug fails with `COLLISION`, or is left alone with `onExisting: "skip"`. Pages edited after import are never overwritten.
- **Errors.** Messages carry line numbers and counts only, never manifest content.

## Test

```sh
node --import tsx --test scripts/fork/cbrain-import/importer.test.mjs
```

The tests use synthetic data in temporary databases.
