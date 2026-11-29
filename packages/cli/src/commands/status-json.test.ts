// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { runCommand } from "citty";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, test, vi } from "vitest";
import { resolveToken } from "@omnesis/core";
import { buildCliFx, gatewayJson, withSpinner, EXIT_AUTH, EXIT_USER_ERROR } from "../utils.js";
import { DEFAULT_REQUEST_TIMEOUT_S, parseRequestTimeoutMs } from "./sql.js";
import { statusCommand } from "./status.js";
import { renderStatus } from "./status-render.js";
import type { AddressInfo } from "node:net";

vi.mock("@omnesis/core", async (original) => ({
  ...(await original<typeof import("@omnesis/core")>()),
  resolveToken: vi.fn(),
}));
vi.mock("../utils.js", async (original) => ({
  ...(await original<typeof import("../utils.js")>()),
  gatewayJson: vi.fn(),
  buildCliFx: vi.fn(),
  withSpinner: vi.fn(async (_label: string, operation: () => Promise<unknown>) => operation()),
  missingTokenMessage: vi.fn(() => "Invented admin token is missing"),
}));
vi.mock("./status-render.js", () => ({ renderStatus: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveToken).mockReturnValue("invented-admin-token");
  vi.mocked(gatewayJson).mockImplementation(async (path) => {
    const responses: Record<string, unknown> = {
      "/admin/sources": {
        items: [{ id: "invented:fixture", type: "invented", accountId: "fixture", config: {} }],
      },
      "/admin/sync/status": { items: [{ sourceId: "invented:fixture", state: "idle" }] },
      "/status": { dbSizeBytes: 4096, diskUsage: { totalBytes: 8192 } },
      "/index/stats": null,
      "/analytics/catalog": { tables: [] },
      "/admin/source-descriptors": { items: [{ id: "invented", unitName: "items" }] },
      "/admin/process-vitals?window=60": null,
      "/health": { version: "1.2.3" },
      "/admin/devices": { items: [] },
      "/documents/stats": { stats: {} },
    };
    if (!(path in responses)) throw new Error("Unexpected gateway request");
    return responses[path] as never;
  });
});
afterEach(() => vi.restoreAllMocks());

test("--json prints one complete status object without terminal rendering or FX requests", async () => {
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await runCommand(statusCommand, { rawArgs: ["--json"] });
  expect(output).toHaveBeenCalledTimes(1);
  const serialized = String(output.mock.calls[0]![0]);
  const data = JSON.parse(serialized);
  expect(data).toMatchObject({
    dbSizeBytes: 4096,
    diskUsageBytes: 8192,
    gatewayVersion: "1.2.3",
    statuses: [{ sourceId: "invented:fixture", state: "idle", unitName: "items" }],
  });
  expect(Number.isFinite(Date.parse(data.timestamp))).toBe(true);
  expect(serialized).toMatch(/\n$/);
  expect(serialized).not.toContain("\u001b");
  expect(renderStatus).not.toHaveBeenCalled();
  expect(buildCliFx).not.toHaveBeenCalled();
  expect(withSpinner).not.toHaveBeenCalled();
});

test("human status retains the spinner, FX and renderer path", async () => {
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await runCommand(statusCommand, { rawArgs: [] });
  expect(withSpinner).toHaveBeenCalledTimes(1);
  expect(buildCliFx).toHaveBeenCalledTimes(1);
  expect(renderStatus).toHaveBeenCalledWith(
    expect.objectContaining({ gatewayVersion: "1.2.3" }),
    undefined,
  );
  expect(output).not.toHaveBeenCalled();
});

test("--json preserves the missing-token error without writing a JSON success", async () => {
  vi.mocked(resolveToken).mockReturnValue(null);
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await expect(runCommand(statusCommand, { rawArgs: ["--json"] })).rejects.toMatchObject({
    exitCode: EXIT_AUTH,
  });
  expect(output).not.toHaveBeenCalled();
  expect(gatewayJson).not.toHaveBeenCalled();
});

test("--json keeps the existing partial-outage defaults machine readable", async () => {
  vi.mocked(gatewayJson).mockRejectedValue(new TypeError("fetch failed"));
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await runCommand(statusCommand, { rawArgs: ["--json"] });
  expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({
    statuses: [],
    dbSizeBytes: null,
    indexStats: null,
    gatewayVersion: null,
  });
});

test("--watch --json is refused before gateway calls or terminal side effects", async () => {
  // An unfixed command must fail locally rather than opening a real watch socket.
  vi.mocked(resolveToken).mockReturnValue(null);
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await expect(runCommand(statusCommand, { rawArgs: ["--watch", "--json"] })).rejects.toMatchObject(
    {
      exitCode: EXIT_USER_ERROR,
      message: "--json cannot be combined with --watch",
    },
  );
  expect(gatewayJson).not.toHaveBeenCalled();
  expect(output).not.toHaveBeenCalled();
  expect(withSpinner).not.toHaveBeenCalled();
});

const execFileAsync = promisify(execFile);
const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

/** Fictional gateway answering only what `omnesis status` reads. */
const ROUTES: Record<string, unknown> = {
  "/admin/sources": { items: [{ id: "example-notes:demo", config: { syncInterval: "5m" } }] },
  "/admin/sync/status": {
    items: [
      {
        sourceId: "example-notes:demo",
        providerId: "example-notes:demo",
        state: "idle",
        lastSyncAt: 1_700_000_000_000,
      },
    ],
  },
  "/status": { dbSizeBytes: 4096, documents: { total: 3, bySource: { "example-notes:demo": 3 } } },
  "/index/stats": null,
  "/analytics/catalog": { tables: [] },
  "/admin/source-descriptors": { items: [] },
  "/admin/process-vitals": null,
  "/health": { version: "9.9.9-test" },
  "/admin/devices": { items: [] },
};

describe("omnesis status --json", () => {
  let server: Server;
  let configDir: string;
  let url: string;

  beforeAll(async () => {
    configDir = mkdtempSync(join(tmpdir(), "omnesis-status-json-"));
    server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      res.setHeader("content-type", "application/json");
      if (path === "/documents/stats") {
        res.end(JSON.stringify({ stats: {} }));
        return;
      }
      if (path in ROUTES) {
        res.end(JSON.stringify(ROUTES[path]));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(configDir, { recursive: true, force: true });
  });

  it("prints the status payload as JSON and exits 0, not the text table", async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", loader, entry, "status", "--json"],
      {
        env: {
          ...process.env,
          OMNESIS_CONFIG_DIR: configDir,
          OMNESIS_GATEWAY_URL: url,
          OMNESIS_TOKEN: "fictional-test-token",
        },
      },
    );
    const payload = JSON.parse(stdout) as {
      statuses: Array<{ sourceId: string; state: string }>;
      gatewayVersion: string | null;
      timestamp: string;
      dbSizeBytes: number | null;
    };
    expect(payload.gatewayVersion).toBe("9.9.9-test");
    expect(payload.statuses).toHaveLength(1);
    expect(payload.statuses[0]).toMatchObject({ sourceId: "example-notes:demo", state: "idle" });
    expect(payload.dbSizeBytes).toBe(4096);
    expect(Number.isNaN(Date.parse(payload.timestamp))).toBe(false);
  }, 60_000);
});

describe("omnesis sql --timeout", () => {
  it("waits past the gateway's 60 s ceiling by default", () => {
    expect(parseRequestTimeoutMs(undefined)).toBe(DEFAULT_REQUEST_TIMEOUT_S * 1000);
    expect(DEFAULT_REQUEST_TIMEOUT_S).toBeGreaterThan(60);
  });

  it("takes seconds", () => {
    expect(parseRequestTimeoutMs("20")).toBe(20_000);
    expect(parseRequestTimeoutMs("1.5")).toBe(1_500);
  });

  it("refuses a value that is not a positive number", () => {
    expect(() => parseRequestTimeoutMs("0")).toThrow(/positive/);
    expect(() => parseRequestTimeoutMs("soon")).toThrow(/positive/);
  });
});
