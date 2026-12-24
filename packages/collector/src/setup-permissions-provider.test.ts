// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { SourceDescriptor, SourceReadAccessResult } from "@omnesis/source-sdk";
import { appleStorePermissions } from "../../providers/apple/src/permissions.js";
import { allDescriptors } from "./source-descriptors.js";
import { runStartupSetupPermissions } from "./setup-permissions-startup.js";
import { createSetupRequest, readSetupReceipt, setupPermissionsDir } from "./setup-permissions.js";

let configDir = "";
afterEach(async () => {
  if (configDir) await rm(configDir, { recursive: true, force: true });
});

test("provider-native access results become truthful scoped receipt statuses", async () => {
  configDir = await mkdtemp(join(tmpdir(), "omnesis-permission-provider-"));
  const stateDir = setupPermissionsDir(configDir);
  const request = await createSetupRequest({ stateDir, now: Date.now(), ttlMs: 60_000 });
  const statuses: SourceReadAccessResult["status"][] = [
    "readable",
    "denied",
    "unavailable",
    "unsupported",
  ];
  const probe = vi.fn(
    async (status: SourceReadAccessResult["status"]): Promise<SourceReadAccessResult> => ({
      status,
    }),
  );
  const descriptors: SourceDescriptor[] = statuses.map((status) => ({
    ...allDescriptors[0]!,
    ...appleStorePermissions(`fixture ${status}`, () => probe(status)),
  }));
  const openSettings = vi.fn(async () => {});
  await runStartupSetupPermissions(configDir, {
    platform: "darwin",
    executable: "/fixture/collector-node",
    descriptors: async () => descriptors,
    openSettings,
  });
  const receipt = await readSetupReceipt(stateDir);
  expect(receipt?.requestId).toBe(request.id);
  expect(receipt?.executable).toBe("/fixture/collector-node");
  expect(receipt?.sources).toEqual([
    { scope: "fixture readable", status: "readable" },
    { scope: "fixture denied", status: "denied" },
    { scope: "fixture unavailable", status: "unavailable" },
    { scope: "fixture unsupported", status: "unavailable" },
  ]);
  expect(probe).toHaveBeenCalledTimes(4);
  expect(openSettings).toHaveBeenCalledOnce();
});
