// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Starts the real collector entry point in its own process, against a
 * throwaway HOME, with the real source registry. The child reports itself as
 * macOS before anything loads, so the darwin-only sources register; only the
 * System Settings call is substituted. The gateway address is closed.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSetupRequest, readSetupReceipt, setupPermissionsDir } from "./setup-permissions.js";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "main.ts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const PRIVATE = "fixture-private-content";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "omnesis-setup-permissions-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function store(mode: number, ...path: string[]): Promise<void> {
  const file = join(root, "home", "Library", ...path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, PRIVATE);
  await chmod(file, mode);
}

describe("collector startup setup check", () => {
  // Root reads a mode-000 file, so the refusal cannot be staged.
  test.skipIf(process.getuid?.() === 0 || process.platform === "win32").each([
    { mode: 0o000, expected: "denied", settings: "opened\n" },
    { mode: 0o600, expected: "readable", settings: "" },
  ])(
    "probes the declared stores from the collector process: $expected",
    async ({ mode, expected, settings }) => {
      await store(mode, "Messages", "chat.db");
      const configDir = join(root, "config");
      const stateDir = setupPermissionsDir(configDir);
      const marker = join(root, "settings-opened");
      const script = join(root, "start.mjs");
      await writeFile(
        script,
        `import { appendFile } from "node:fs/promises";
Object.defineProperty(process, "platform", { value: "darwin" });
const { main } = await import(${JSON.stringify(pathToFileURL(MAIN).href)});
await main({ setupPermissions: {
  openSettings: () => appendFile(${JSON.stringify(marker)}, "opened\\n"),
} });
`,
      );
      const request = await createSetupRequest({ stateDir, now: Date.now(), ttlMs: 90_000 });

      const child = spawn(process.execPath, ["--import", TSX, script], {
        env: {
          PATH: process.env.PATH,
          HOME: join(root, "home"),
          OMNESIS_CONFIG_DIR: configDir,
          OMNESIS_GATEWAY_URL: "https://127.0.0.1:1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += String(chunk)));
      child.stderr.on("data", (chunk) => (output += String(chunk)));
      const exited = new Promise((resolve) => child.once("exit", resolve));
      try {
        await vi.waitFor(
          async () => {
            expect((await readSetupReceipt(stateDir))?.complete, output).toBe(true);
          },
          { timeout: 60_000, interval: 100 },
        );
      } finally {
        child.kill("SIGKILL");
        await exited;
      }

      const receipt = await readSetupReceipt(stateDir);
      expect(receipt?.requestId).toBe(request.id);
      expect(receipt?.executable).toBe(process.execPath);
      const status = Object.fromEntries(
        receipt!.sources.map((source) => [source.scope, source.status]),
      );
      expect(status["Selected Messages store"]).toBe(expected);
      expect(status["Selected Calendar store"]).toBe("unavailable");
      expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe(settings);
      expect(existsSync(join(stateDir, `claimed-${request.id}`))).toBe(true);
      expect((await stat(join(stateDir, `receipt-${request.id}.json`))).mode & 0o777).toBe(0o600);
      expect(await readFile(join(stateDir, `receipt-${request.id}.json`), "utf8")).not.toContain(
        PRIVATE,
      );
      expect(output).not.toContain(PRIVATE);
    },
    90_000,
  );
});
