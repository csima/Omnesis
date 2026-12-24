// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The one-shot permission check an explicit setup asks the running collector
 * to make, so the protected read comes from the program that later syncs.
 *
 * `<configDir>/setup-permissions/` holds `request.json`, written by the CLI,
 * and `receipt.json`, written by the collector. A collector claims a request
 * by renaming it before it touches anything, so a crash, a denial or a restart
 * never repeats the check; only a new request does. Without a request a start
 * does nothing. Neither file holds source content.
 *
 * This module imports no provider, so the CLI can use it cheaply.
 */

import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Version of the request/receipt files; `--capability` prints the same number. */
export const SETUP_PERMISSIONS_VERSION = 1;
export const SETUP_PERMISSIONS_CAPABILITY = `collector-setup-permissions/${SETUP_PERMISSIONS_VERSION}`;

const PROBE_TIMEOUT_MS = 5_000;
const SETTINGS_TIMEOUT_MS = 5_000;

export type SetupPermissionStatus = "readable" | "denied" | "unavailable";

export interface SetupPermissionRequest {
  id: string;
  expiresAt: number;
}

export interface SetupPermissionResult {
  requestId: string;
  /** The program that made the reads, which is the one to allow. */
  executable: string;
  sources: { scope: string; status: SetupPermissionStatus }[];
}

export interface SetupPermissionReceipt extends SetupPermissionResult {
  version: typeof SETUP_PERMISSIONS_VERSION;
  /** False while checks are still running; unfinished scopes read `unavailable`. */
  complete: boolean;
}

export interface SetupPermissionProbe {
  scope: string;
  probe: (signal: AbortSignal) => Promise<{ status: SetupPermissionStatus }>;
}

export function setupPermissionsDir(configDir: string): string {
  return join(configDir, "setup-permissions");
}

async function writePrivate(stateDir: string, name: string, value: unknown): Promise<void> {
  const temporary = join(stateDir, `.${name}-${randomUUID()}`);
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, join(stateDir, name));
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Arm one check, replacing any earlier request and its receipt. */
export async function createSetupRequest(options: {
  stateDir: string;
  now: number;
  ttlMs: number;
}): Promise<SetupPermissionRequest> {
  const { stateDir, now, ttlMs } = options;
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await chmod(stateDir, 0o700);
  await rm(join(stateDir, "receipt.json"), { force: true });
  const request = { id: randomUUID(), expiresAt: now + ttlMs };
  await writePrivate(stateDir, "request.json", {
    version: SETUP_PERMISSIONS_VERSION,
    ...request,
  });
  return request;
}

/** Withdraw a request nobody claimed, so it cannot fire after setup has ended. */
export async function cancelSetupRequest(stateDir: string): Promise<void> {
  await rm(join(stateDir, "request.json"), { force: true });
}

export async function readSetupReceipt(stateDir: string): Promise<SetupPermissionReceipt | null> {
  const value = await readJson(join(stateDir, "receipt.json"));
  if (
    value?.version !== SETUP_PERMISSIONS_VERSION ||
    typeof value.requestId !== "string" ||
    typeof value.executable !== "string" ||
    !Array.isArray(value.sources)
  )
    return null;
  return value as unknown as SetupPermissionReceipt;
}

/** Take the pending request, if there is one that is still current. */
async function claimRequest(stateDir: string, now: number): Promise<string | null> {
  const claim = join(stateDir, `claim-${randomUUID()}.json`);
  try {
    await rename(join(stateDir, "request.json"), claim);
  } catch {
    return null;
  }
  const request = await readJson(claim);
  await rm(claim, { force: true });
  if (
    request?.version !== SETUP_PERMISSIONS_VERSION ||
    typeof request.id !== "string" ||
    typeof request.expiresAt !== "number" ||
    now >= request.expiresAt
  )
    return null;
  return request.id;
}

/** Settle within `timeoutMs` whatever `work` does; `fallback` on failure or timeout. */
async function bounded<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(fallback);
        }, timeoutMs);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export async function runSetupRequest(options: {
  stateDir: string;
  platform: NodeJS.Platform;
  now: number;
  executable: string;
  probes: SetupPermissionProbe[] | (() => Promise<SetupPermissionProbe[]>);
  openSettings: () => Promise<void>;
}): Promise<SetupPermissionResult | null> {
  const { stateDir, executable } = options;
  if (options.platform !== "darwin") return null;
  const requestId = await claimRequest(stateDir, options.now);
  if (!requestId) return null;

  const probes = typeof options.probes === "function" ? await options.probes() : options.probes;
  const sources = probes.map(({ scope }): SetupPermissionResult["sources"][number] => ({
    scope,
    status: "unavailable",
  }));
  // Writes are serialized so a slower, older snapshot never lands last.
  let written = Promise.resolve();
  const record = (complete: boolean): Promise<void> => {
    const receipt: SetupPermissionReceipt = {
      version: SETUP_PERMISSIONS_VERSION,
      requestId,
      executable,
      complete,
      sources: sources.map((source) => ({ ...source })),
    };
    written = written.then(() => writePrivate(stateDir, "receipt.json", receipt)).catch(() => {});
    return written;
  };
  await record(false);

  await Promise.all(
    probes.map(async ({ probe }, index) => {
      // Only the status leaves the probe: anything else it returns is dropped here.
      const status = await bounded<SetupPermissionStatus>(
        async (signal) => {
          const result = (await probe(signal)).status;
          return result === "readable" || result === "denied" ? result : "unavailable";
        },
        PROBE_TIMEOUT_MS,
        "unavailable",
      );
      sources[index]!.status = status;
      await record(false);
    }),
  );
  if (sources.some((source) => source.status === "denied")) {
    await bounded(async () => options.openSettings(), SETTINGS_TIMEOUT_MS, undefined);
  }
  await record(true);
  return { requestId, executable, sources };
}
