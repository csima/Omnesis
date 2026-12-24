// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The CLI side of the setup permission check: arm a request, restart the
 * collector so it makes the reads itself, wait a bounded time and report.
 */

import { randomUUID } from "node:crypto";
import {
  cancelSetupRequest,
  createSetupRequest,
  readSetupReceipt,
  setupPermissionsDir,
  SETUP_PERMISSIONS_VERSION,
  type SetupPermissionReceipt,
  type SetupPermissionResult,
} from "@omnesis/collector/setup-permissions";

const WAIT_TIMEOUT_MS = 60_000;
const POLL_MS = 250;

export type SetupPermissionState = "complete" | "timeout" | "unsupported" | "unavailable";

type Read = SetupPermissionResult & Partial<Pick<SetupPermissionReceipt, "complete">>;

/** Poll for this request's result. Never waits past `timeoutMs`, even on a hung read. */
export function waitForSetupPermissions(options: {
  requestId: string;
  read: () => Promise<Read | null>;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<{ state: SetupPermissionState; result: Read | null }> {
  return new Promise((resolve) => {
    let latest: Read | null = null;
    let poll: NodeJS.Timeout | undefined;
    let done = false;
    const finish = (state: SetupPermissionState): void => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(poll);
      options.signal.removeEventListener("abort", abort);
      resolve({ state, result: latest });
    };
    const abort = (): void => finish("unavailable");
    const deadline = setTimeout(() => finish("timeout"), options.timeoutMs);
    options.signal.addEventListener("abort", abort, { once: true });
    const next = async (): Promise<void> => {
      const result = await options.read().catch(() => null);
      if (done) return;
      if (result?.requestId === options.requestId) {
        latest = result;
        if (result.complete !== false) return finish("complete");
      }
      poll = setTimeout(() => void next(), POLL_MS);
    };
    if (options.signal.aborted) abort();
    else void next();
  });
}

const STATUS_TEXT = {
  readable: "access confirmed (readable)",
  denied: "still needed (access denied)",
  unavailable: "unable to verify (store missing or not readable)",
} as const;

export function summarizeSetupPermissions(options: {
  requestId: string;
  result: SetupPermissionResult | null;
  state: SetupPermissionState;
  command?: string;
}): string {
  const command = options.command ?? "omnesis";
  const retry = `Check again: ${command} service setup-permissions (or re-run the install command).`;
  // A receipt from an earlier attempt says nothing about this one.
  const result = options.result?.requestId === options.requestId ? options.result : null;
  const lines = ["Collector permissions:"];
  if (!result) {
    const why = {
      complete: "the collector returned no result for this attempt",
      timeout: "the collector did not answer in time",
      unsupported: "this collector does not support the setup check (unsupported)",
      unavailable: "the collector service could not be reached",
    }[options.state];
    lines.push(`  Full Disk Access: not checked — ${why}.`, `  ${retry}`);
    return lines.join("\n");
  }
  if (options.state !== "complete") {
    lines.push("  The check did not finish; the results below are partial.");
  }
  for (const source of result.sources) {
    lines.push(`  ${source.scope}: ${STATUS_TEXT[source.status]}`);
  }
  lines.push(
    "  These results cover only the stores listed; Full Disk Access as a whole cannot be verified.",
    `  Program that made the check: ${result.executable}`,
  );
  if (options.state !== "complete" || result.sources.some((s) => s.status !== "readable")) {
    lines.push(
      "  If access is still needed: System Settings → Privacy & Security → Full Disk Access,",
      "  and turn on that program. If it is not listed, add it with + (Command-Shift-G",
      "  accepts the full path above).",
      `  Then restart the collector: ${command} service restart collector`,
      `  ${retry}`,
    );
  }
  return lines.join("\n");
}

/** One explicit attempt. Reports every outcome as text and never fails the caller. */
export async function checkSetupPermissions(options: {
  platform: NodeJS.Platform;
  configDir: string;
  collectorInstalled: boolean;
  restartCollector: () => Promise<void>;
  command?: string;
  timeoutMs?: number;
}): Promise<{ text: string; report: Record<string, unknown> }> {
  const skipped = (text: string) => ({
    text,
    report: { version: SETUP_PERMISSIONS_VERSION, state: "unavailable" },
  });
  if (options.platform !== "darwin") return skipped("No macOS permissions to check here.");
  if (!options.collectorInstalled) {
    return skipped("Collector permissions: not checked — no collector service is installed.");
  }
  const timeoutMs = options.timeoutMs ?? WAIT_TIMEOUT_MS;
  const stateDir = setupPermissionsDir(options.configDir);
  const requestId = randomUUID();
  const interrupted = new AbortController();
  // An interrupted setup withdraws its attempt before the process goes away.
  const onSignal = (signal: NodeJS.Signals): void => {
    interrupted.abort();
    withdraw();
    stopListening();
    // With no other handler, keep the signal's default of ending the process.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  const withdraw = (): void => {
    try {
      cancelSetupRequest(stateDir, requestId);
    } catch {
      // The request still expires with the wait.
    }
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const stopListening = (): void => {
    for (const signal of signals) process.off(signal, onSignal);
  };
  // Ahead of the CLI's own handler, which exits at once.
  for (const signal of signals) process.prependListener(signal, onSignal);
  let outcome: { state: SetupPermissionState; result: Read | null } = {
    state: "unavailable",
    result: null,
  };
  try {
    // The request exists before the restart, so the new process cannot miss it.
    // It expires with the wait: nothing opens after setup has finished.
    await createSetupRequest({ stateDir, now: Date.now(), ttlMs: timeoutMs, id: requestId });
    // Interrupted while the request was being written: withdraw it and stop.
    if (interrupted.signal.aborted) withdraw();
    else await options.restartCollector();
    outcome = await waitForSetupPermissions({
      requestId,
      read: () => readSetupReceipt(stateDir, requestId),
      timeoutMs,
      signal: interrupted.signal,
    });
  } catch {
    // Reported below as unavailable; the cause is in the service's own logs.
  }
  withdraw();
  stopListening();
  const { state, result } = outcome;
  return {
    text: summarizeSetupPermissions({ requestId, state, result, command: options.command }),
    report: {
      version: SETUP_PERMISSIONS_VERSION,
      state,
      requestId,
      ...(result ? { executable: result.executable, sources: result.sources } : {}),
    },
  };
}
