// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("./check-upstream.mjs", import.meta.url));
const entry = "packages/gateway/src/server.ts";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "omnesis-history-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "fork");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  function change(file, value) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), value);
    git("add", "--", file);
    git("commit", "-qm", "Fixture commit");
    return git("rev-parse", "HEAD");
  }
  function run(...args) {
    return spawnSync(process.execPath, [checker, ...args], { cwd, env, encoding: "utf8" });
  }
  const base = change(entry, "initial\n");
  git("branch", "upstream", base);
  return { base, change, git, run };
}

test("rehearses a conflict without changing refs, checkout or object store", (t) => {
  const { git, run, change, base } = fixture(t);
  change(entry, "local\n");
  git("switch", "-q", "upstream");
  change(entry, "incoming\n");
  change("rename me\nsecond line", "other\n");
  const snapshot = () => [git("show-ref"), git("status", "-sb"), git("count-objects")];
  const before = snapshot();
  const result = run("fork", "upstream");
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.base, base);
  assert.equal(report.incomingCount, 2);
  assert.deepEqual(report.review, [entry]);
  assert.deepEqual(report.overlap, [entry]);
  assert.deepEqual(report.conflicts, [entry]);
  assert.deepEqual(snapshot(), before);
});

test("checks both parents, detects new shared edits and accepts an integrated tip", (t) => {
  const { git, run, change } = fixture(t);
  const fork = change("local", "x");
  git("switch", "-q", "upstream");
  const upstream = change("new", "y");
  assert.equal(run(fork, upstream).status, 0);
  for (const [head, missing] of [
    [fork, upstream],
    [upstream, fork],
  ]) {
    const result = run(fork, upstream, head);
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.stdout).missingAncestors, [missing]);
  }
  git("merge", "-q", "--no-edit", fork);
  change("packages/gateway/src/authored/index.ts", "module");
  change("another shared path", "review");
  const result = run(fork, upstream, "HEAD");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).reviewCandidate, ["another shared path"]);
  assert.equal(JSON.parse(run("HEAD", upstream).stdout).upstreamIncluded, true);
  assert.equal(run("--help", "upstream").status, 2);
});
