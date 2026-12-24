// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runSetupRequest, setupPermissionsDir } from "@omnesis/collector/setup-permissions";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { checkSetupPermissions } from "./setup-permissions.js";

const MODULE = join(dirname(fileURLToPath(import.meta.url)), "setup-permissions.ts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "omnesis-setup-cli-"));
});

afterEach(async () => {
  await rm(configDir, { recursive: true, force: true });
});

function collectorStart() {
  const probe = vi.fn(async () => ({ status: "readable" as const }));
  const result = runSetupRequest({
    stateDir: setupPermissionsDir(configDir),
    platform: "darwin",
    now: Date.now(),
    executable: "/fixture/node",
    probes: [{ scope: "fixture", probe }],
    openSettings: async () => {},
  });
  return { probe, result };
}

describe("setup attempts from the CLI", () => {
  test("an earlier invocation giving up leaves the later one able to complete", async () => {
    let restarted!: () => void;
    const firstRestarted = new Promise<void>((resolve) => (restarted = resolve));
    const check = (restartCollector: () => Promise<void>, timeoutMs: number) =>
      checkSetupPermissions({
        platform: "darwin",
        configDir,
        collectorInstalled: true,
        restartCollector,
        timeoutMs,
      });
    const first = check(async () => restarted(), 500);
    await firstRestarted;
    const second = check(async () => {
      await first;
      await collectorStart().result;
    }, 10_000);

    expect((await first).report.state).toBe("timeout");
    expect((await second).report).toMatchObject({
      state: "complete",
      sources: [{ scope: "fixture", status: "readable" }],
    });
  });

  test.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM"] as const)(
    "%s withdraws the attempt and still ends the process",
    async (signal) => {
      const script = join(configDir, "setup.mjs");
      await writeFile(
        script,
        `const { checkSetupPermissions } = await import(${JSON.stringify(pathToFileURL(MODULE).href)});
await checkSetupPermissions({
  platform: "darwin",
  configDir: ${JSON.stringify(configDir)},
  collectorInstalled: true,
  restartCollector: async () => {
    process.stdout.write("armed\\n");
    // stability-ok: holds the restart open until the test's signal ends the process
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  },
});
`,
      );
      const child = spawn(process.execPath, ["--conditions=source", "--import", TSX, script], {
        env: { PATH: process.env.PATH, HOME: configDir },
        stdio: ["ignore", "pipe", "inherit"],
      });
      const exited = new Promise((resolve) => child.once("exit", (_code, by) => resolve(by)));
      try {
        await new Promise((resolve) => child.stdout.once("data", resolve));
        child.kill(signal);
        expect(await exited).toBe(signal);
      } finally {
        child.kill("SIGKILL");
      }
      const start = collectorStart();
      await expect(start.result).resolves.toBeNull();
      expect(start.probe).not.toHaveBeenCalled();
    },
    30_000,
  );
});
