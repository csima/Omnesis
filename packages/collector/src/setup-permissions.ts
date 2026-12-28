// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The one-shot permission check an explicit setup asks the running collector
 * to make, so the protected read comes from the program that later syncs.
 *
 * `<configDir>/setup-permissions/` holds, per attempt id:
 *
 * - `current.json`, the latest attempt and its expiry. The CLI publishes a
 *   request with this one atomic rename, so the last one published wins whole.
 *   Without it a start does nothing.
 * - `claimed-<id>`, created exclusively by the collector before it touches
 *   anything, so a crash, a denial or a restart never repeats the check; only a
 *   new request does.
 * - `canceled-<id>`, written by the CLI when it stops waiting.
 * - `receipt-<id>.json`, written by the collector.
 *
 * A claimed attempt stays authorized only while it is the current one, unexpired
 * and not canceled, and the collector checks that again before every probe and
 * before opening Settings. No file is read and then removed or overwritten on
 * the strength of what was read, and apart from publishing `current.json` an
 * attempt only ever writes files under its own id. None holds source content.
 *
 * This module imports no provider, so the CLI can use it cheaply.
 */

import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

/** Version of the request/receipt files; `--capability` prints the same number. */
export const SETUP_PERMISSIONS_VERSION = 1;
export const SETUP_PERMISSIONS_CAPABILITY = `collector-setup-permissions/${SETUP_PERMISSIONS_VERSION}`;

const PROBE_TIMEOUT_MS = 5_000;
const SETTINGS_TIMEOUT_MS = 5_000;
/** Long past any wait, so no caller is still reading an attempt this old. */
const ATTEMPT_RETENTION_MS = 60 * 60_000;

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
  probe: (signal: AbortSignal) => Promise<{ status: string }>;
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

const receiptName = (id: string): string => `receipt-${id}.json`;
const canceledName = (id: string): string => `canceled-${id}`;
const claimedName = (id: string): string => `claimed-${id}`;
const ATTEMPT_PREFIXES = ["receipt-", "canceled-", "claimed-"];

async function pruneAttempts(stateDir: string, now: number): Promise<void> {
  for (const name of await readdir(stateDir)) {
    if (!ATTEMPT_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const path = join(stateDir, name);
    const info = await stat(path).catch(() => null);
    if (info && now - info.mtimeMs > ATTEMPT_RETENTION_MS) await rm(path, { force: true });
  }
}

/** Arm one check. It supersedes any earlier attempt, claimed or not. */
export async function createSetupRequest(options: {
  stateDir: string;
  now: number;
  ttlMs: number;
  /** Chosen by a caller that must be able to withdraw it while it is being written. */
  id?: string;
}): Promise<SetupPermissionRequest> {
  const { stateDir, now, ttlMs, id = randomUUID() } = options;
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await chmod(stateDir, 0o700);
  await pruneAttempts(stateDir, Date.now()).catch(() => {});
  const request = { id, expiresAt: now + ttlMs };
  await writePrivate(stateDir, "current.json", { version: SETUP_PERMISSIONS_VERSION, ...request });
  return request;
}

/**
 * Withdraw one attempt, claimed or not, so it starts nothing further. A native
 * call or Settings open already made cannot be recalled. Synchronous, so it
 * also works from a signal handler.
 */
export function cancelSetupRequest(stateDir: string, requestId: string): void {
  writeFileSync(join(stateDir, canceledName(requestId)), "", { mode: 0o600 });
}

async function currentRequest(stateDir: string): Promise<SetupPermissionRequest | null> {
  const value = await readJson(join(stateDir, "current.json"));
  if (
    value?.version !== SETUP_PERMISSIONS_VERSION ||
    typeof value.id !== "string" ||
    typeof value.expiresAt !== "number"
  )
    return null;
  return { id: value.id, expiresAt: value.expiresAt };
}

/** Whether this attempt may still start something. Unreadable state means no. */
async function isAuthorized(
  stateDir: string,
  requestId: string,
  now: () => number,
): Promise<boolean> {
  const current = await currentRequest(stateDir);
  if (current?.id !== requestId) return false;
  try {
    await stat(join(stateDir, canceledName(requestId)));
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  return now() < current.expiresAt;
}

/** The receipt of `requestId`, or of the latest attempt when none is named. */
export async function readSetupReceipt(
  stateDir: string,
  requestId?: string,
): Promise<SetupPermissionReceipt | null> {
  const id = requestId ?? (await currentRequest(stateDir))?.id;
  if (!id) return null;
  const value = await readJson(join(stateDir, receiptName(id)));
  if (
    value?.version !== SETUP_PERMISSIONS_VERSION ||
    value.requestId !== id ||
    typeof value.executable !== "string" ||
    !Array.isArray(value.sources)
  )
    return null;
  return value as unknown as SetupPermissionReceipt;
}

/** Take the current request, if it is still authorized and nobody has before. */
async function claimRequest(stateDir: string, now: () => number): Promise<string | null> {
  const current = await currentRequest(stateDir);
  if (!current || !(await isAuthorized(stateDir, current.id, now))) return null;
  try {
    // Exclusive creation: of any number of collectors, one gets the attempt.
    await writeFile(join(stateDir, claimedName(current.id)), "", { mode: 0o600, flag: "wx" });
  } catch {
    return null;
  }
  return current.id;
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
  // `options.now` advanced by the time spent here; the wall clock also counts sleep.
  const startedAt = Date.now();
  const started = performance.now();
  const now = (): number =>
    options.now + Math.max(Date.now() - startedAt, performance.now() - started);
  const requestId = await claimRequest(stateDir, now);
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
    written = written
      .then(() => writePrivate(stateDir, receiptName(requestId), receipt))
      .catch(() => {});
    return written;
  };
  await record(false);

  await Promise.all(
    probes.map(async ({ probe }, index) => {
      // Only the status leaves the probe: anything else it returns is dropped here.
      const status = await bounded<SetupPermissionStatus>(
        async (signal) => {
          if (!(await isAuthorized(stateDir, requestId, now))) return "unavailable";
          if (signal.aborted) return "unavailable";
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
    await bounded(
      async (signal) => {
        if (!(await isAuthorized(stateDir, requestId, now)) || signal.aborted) return;
        await options.openSettings();
      },
      SETTINGS_TIMEOUT_MS,
      undefined,
    );
  }
  await record(true);
  return { requestId, executable, sources };
}
