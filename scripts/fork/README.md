# Rehearse an upstream refresh

Run in a trusted development clone with full Git history, Git 2.38 or newer and the repository's supported Node version. Verify the fork and upstream remotes, then refresh their tracking refs before starting. The checker uses local commits only. It places temporary merge objects outside the repository, leaves the checkout and refs unchanged and emits JSON.

```sh
node --test scripts/fork/check-upstream.test.mjs
node scripts/fork/check-upstream.mjs origin/main upstream/main
```

Record the full `fork` and `upstream` IDs from that run. Exit 0 indicates a clean rehearsal. Exit 1 means Git found conflicts. Exit 2 indicates an incomplete check. Skip the merge if `upstreamIncluded` is true. Inspect `overlap` even on clean merges. The `review` list flags upstream changes to the registration files in the checker's shared path manifest.

Use a separate development worktree from the recorded fork SHA. Merge the recorded upstream SHA preserving both parents, resolve conflicts and commit. In the candidate worktree, replace the two variables below with those original IDs. Include this step even after manual conflict resolution.

```sh
node scripts/fork/check-upstream.mjs "${FORK_SHA:?}" "${UPSTREAM_SHA:?}" HEAD
npm run checks:affected -- --base "${FORK_SHA:?}"
npm run checks:full
```

In candidate mode, exit 1 means at least one original tip is absent from the candidate history. The conflict list still describes the original input pair. Review `reviewCandidate` for existing integration hooks and newly changed paths outside the authored module. Inspect each shared diff for changes beyond registration, including permissions, writer priorities and migration order. Add new shared boundaries to the manifest after review.

Ancestry alone cannot detect a discarded implementation. Recheck fork regression fixtures, old and fresh schemas, disabled behavior, scoped tool discovery, stale edits and recovery on synthetic data before releasing.
