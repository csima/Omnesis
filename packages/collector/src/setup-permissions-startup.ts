// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/** Wires a pending setup request to the providers' own Full Disk Access probes. */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createLogger, toErrorMessage } from "@omnesis/core";
import {
  runSetupRequest,
  setupPermissionsDir,
  type SetupPermissionProbe,
} from "./setup-permissions.js";
import type { SourceDescriptor } from "@omnesis/source-sdk";

const log = createLogger("collector:setup-permissions");

const FULL_DISK_ACCESS_PANE =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";

/** One probe per source that declares Full Disk Access for its local store. */
export function fullDiskAccessProbes(
  descriptors: SourceDescriptor[],
  configDir: string,
): SetupPermissionProbe[] {
  return descriptors.flatMap((descriptor) => {
    const probe = descriptor.probePermissionAccess;
    const requirement = descriptor.permissionRequirements?.find(
      (candidate) =>
        candidate.kind === "protected-files" &&
        candidate.actions.some(
          (action) =>
            action.kind === "open-system-settings" && action.category === "full-disk-access",
        ),
    );
    if (!probe || !requirement) return [];
    return [
      {
        scope: requirement.scope,
        probe: (signal: AbortSignal) => probe({ configDir, params: {}, signal }),
      },
    ];
  });
}

export interface StartupSetupDeps {
  platform: NodeJS.Platform;
  executable: string;
  descriptors: () => Promise<SourceDescriptor[]>;
  openSettings: () => Promise<void>;
}

const defaultDeps: StartupSetupDeps = {
  platform: process.platform,
  executable: process.execPath,
  descriptors: async () => (await import("./source-descriptors.js")).allDescriptors,
  openSettings: async () => {
    await promisify(execFile)("open", [FULL_DISK_ACCESS_PANE], { timeout: 4_000 });
  },
};

/** Never throws: a setup check must not keep the collector from starting. */
export async function runStartupSetupPermissions(
  configDir: string,
  overrides: Partial<StartupSetupDeps> = {},
): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  try {
    const result = await runSetupRequest({
      stateDir: setupPermissionsDir(configDir),
      platform: deps.platform,
      now: Date.now(),
      executable: deps.executable,
      probes: async () => fullDiskAccessProbes(await deps.descriptors(), configDir),
      openSettings: deps.openSettings,
    });
    if (result) {
      const denied = result.sources.filter((source) => source.status === "denied").length;
      log.info(
        `Setup permission check finished: ${denied} of ${result.sources.length} local stores refused to ${result.executable}`,
      );
    }
  } catch (error) {
    log.warn(`Setup permission check could not run: ${toErrorMessage(error)}`);
  }
}
