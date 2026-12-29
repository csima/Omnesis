// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// Keep the integration manifest here. A new shared path needs an explicit review.
const gateway = "packages/gateway/src/";
const shared = new Set([
  ...[
    "data/keyed-migrations.ts",
    "data/schema.ts",
    "scheduler/writer-handlers.ts",
    "scheduler/write-ops.ts",
    "write-gate.ts",
    "server.ts",
    "http/routes/mcp-streamable.ts",
    "access/store-audit.ts",
    "restore/authority-policy.ts",
  ].map((path) => gateway + path),
  // Portal registration for the Decisions editor: navigation, routes, styles and catalogs.
  ...[
    "js/app.js",
    "js/lib/router.js",
    "js/lib/navigation.js",
    "css/style.css",
    ...["de", "en", "es", "fr", "it", "ja", "ko", "pt", "ru", "zh"].map(
      (lang) => `js/i18n/${lang}.js`,
    ),
  ].map((path) => "packages/gateway/portal/" + path),
  "scripts/release/released-migrations.json",
  "scripts/release/released-http.json",
  "scripts/nx/bundles.mjs",
  "scripts/seeded-state/artifact.mjs",
  "docs/e2e-suites.md",
]);

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

function resolve(ref) {
  return git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
}

function paths(base, tip) {
  const names = git("diff", "--name-only", "--no-renames", "-z", base, tip, "--");
  return names.split("\0").filter(Boolean);
}

// merge-tree writes loose objects. Isolate them, including when run from a linked worktree.
function rehearse(fork, upstream) {
  const original = git("rev-parse", "--path-format=absolute", "--git-path", "objects").trim();
  const scratch = mkdtempSync(join(tmpdir(), "omnesis-merge-"));
  try {
    const env = {
      ...process.env,
      GIT_OBJECT_DIRECTORY: scratch,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [
        JSON.stringify(original),
        process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
      ]
        .filter(Boolean)
        .join(delimiter),
    };
    const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z"];
    try {
      execFileSync("git", [...args, fork, upstream], { env, maxBuffer: 32 * 1024 * 1024 });
      return [];
    } catch (error) {
      if (error.status !== 1) throw error;
      const names = error.stdout.toString().split("\0").slice(1).filter(Boolean);
      if (!names.length) throw error;
      return names;
    }
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

function check(forkRef = "origin/main", upstreamRef = "upstream/main", candidateRef) {
  if (git("rev-parse", "--is-shallow-repository").trim() !== "false") {
    throw new Error("Use full history to verify ancestry.");
  }
  const fork = resolve(forkRef);
  const upstream = resolve(upstreamRef);
  const base = git("merge-base", "--all", fork, upstream).trim();
  if (base.includes("\n")) throw new Error("Multiple merge bases. Inspect history manually.");
  const forkPaths = paths(base, fork);
  const incoming = new Set(paths(base, upstream));
  const overlap = forkPaths.filter((path) => incoming.has(path));
  const result = {
    fork,
    upstream,
    base,
    upstreamIncluded: base === upstream,
    forkPaths,
    incomingCount: incoming.size,
    overlap,
    review: [...shared].filter((path) => incoming.has(path)),
    conflicts: rehearse(fork, upstream),
  };
  if (candidateRef) {
    const candidate = resolve(candidateRef);
    const missing = [fork, upstream].filter((tip) => git("rev-list", "-1", tip, "^" + candidate));
    result.candidate = candidate;
    result.missingAncestors = missing;
    const prior = new Set(forkPaths);
    result.reviewCandidate = paths(upstream, candidate).filter(
      (path) => shared.has(path) || (!prior.has(path) && !path.startsWith(gateway + "authored/")),
    );
    process.exitCode = missing.length ? 1 : 0;
  } else {
    process.exitCode = result.conflicts.length ? 1 : 0;
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

try {
  if (process.argv.length > 5) throw new Error("Expected [fork [upstream [candidate]]]");
  check(...process.argv.slice(2));
} catch (error) {
  process.stderr.write(error.message + "\n");
  process.exitCode = 2;
}
