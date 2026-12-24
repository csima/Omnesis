// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vitest";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = pathToFileURL(join(rootDir, "cli/src/index.ts")).href;
const collector = pathToFileURL(join(rootDir, "collector/src/main.ts")).href;
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
let root = "";

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

test("the real CLI retry arms before restarting the real collector and each retry has a fresh receipt", async () => {
  root = await mkdtemp(join(tmpdir(), "omnesis-permission-entry-"));
  const home = join(root, "home");
  const config = join(root, "config");
  const bin = join(root, "bin");
  const calls = join(root, "calls");
  await mkdir(join(home, "Library/LaunchAgents"), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(home, "Library/LaunchAgents/dev.omnesis.collector.plist"), "fixture");
  await writeFile(join(bin, "launchctl"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$CALLS"\nexit 0\n`);
  await chmod(join(bin, "launchctl"), 0o700);
  const cliStart = join(root, "cli.mjs");
  const collectorStart = join(root, "collector.mjs");
  await writeFile(
    cliStart,
    `Object.defineProperty(process, "platform", { value: "darwin" });\nprocess.argv = [process.execPath, ${JSON.stringify(fileURLToPath(cli))}, "service", "setup-permissions", "--config-dir", ${JSON.stringify(config)}, "--json"];\nawait import(${JSON.stringify(cli)});\n`,
  );
  await writeFile(
    collectorStart,
    `Object.defineProperty(process, "platform", { value: "darwin" });\nconst { main } = await import(${JSON.stringify(collector)});\nawait main({ setupPermissions: { openSettings: async () => {} } });\n`,
  );
  const env = {
    HOME: home,
    NODE_ENV: "test",
    PATH: `${bin}:${process.env.PATH}`,
    CALLS: calls,
    OMNESIS_CONFIG_DIR: config,
    OMNESIS_GATEWAY_URL: "https://127.0.0.1:1",
  };
  const ids: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const cliProcess = spawn(process.execPath, ["--import", tsx, cliStart], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    cliProcess.stdout.on("data", (chunk) => (output += String(chunk)));
    cliProcess.stderr.on("data", (chunk) => (output += String(chunk)));
    const cliExit = new Promise<number | null>((resolve) => cliProcess.once("exit", resolve));
    let collectorProcess: ReturnType<typeof spawn> | undefined;
    try {
      await vi.waitFor(
        async () => {
          const lines = (await readFile(calls, "utf8"))
            .split("\n")
            .filter((line) => line.startsWith("kickstart"));
          expect(lines).toHaveLength(attempt);
        },
        { timeout: 60_000, interval: 100 },
      );
      const request = JSON.parse(
        await readFile(join(config, "setup-permissions/request.json"), "utf8"),
      ) as { id: string };
      ids.push(request.id);
      collectorProcess = spawn(process.execPath, ["--import", tsx, collectorStart], {
        env,
        stdio: "ignore",
      });
      expect(await cliExit, output).toBe(0);
      const report = JSON.parse(output) as {
        requestId: string;
        state: string;
        executable: string;
        sources: unknown[];
      };
      expect(report.requestId).toBe(request.id);
      expect(report.state).toBe("complete");
      expect(report.executable).toBe(process.execPath);
      expect(report.sources.length).toBeGreaterThan(0);
    } finally {
      if (collectorProcess && collectorProcess.exitCode === null) {
        const exited = new Promise((resolve) => collectorProcess!.once("exit", resolve));
        collectorProcess.kill("SIGKILL");
        await exited;
      }
      if (cliProcess.exitCode === null) {
        cliProcess.kill("SIGKILL");
        await cliExit;
      }
    }
  }
  expect(ids[0]).not.toBe(ids[1]);
}, 120_000);
