// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AUTHORED_GRANTS_FILE, AuthoredGrantsFile, parseAuthoredGrants } from "./grants.js";

const posix = process.platform !== "win32";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omnesis-authored-grants-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeGrants(content: unknown, mode = 0o600): string {
  const path = join(dir, AUTHORED_GRANTS_FILE);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  chmodSync(path, mode);
  return path;
}

const validFile = {
  version: 1,
  grants: [
    {
      id: "editor",
      principalId: "principal-fictional",
      namespaces: ["research", "research"],
      operations: ["get", "list", "create", "get"],
    },
    {
      id: "editor-agent",
      principalId: "principal-fictional",
      agent: {
        issuer: "https://host.example.com/",
        person: " Maya.Reeves@Example.com ",
        agent: "INSTANCE:Agent-One",
      },
      namespaces: ["research"],
      operations: ["get"],
      expiresAt: 1_900_000_000_000,
    },
  ],
};

describe("authored grants file", () => {
  it("denies everything while the file is absent", () => {
    expect(new AuthoredGrantsFile(dir).load()).toEqual({ ok: false, reason: "missing" });
  });

  it("parses and normalizes an owner-only file", () => {
    writeGrants(validFile);
    const snapshot = new AuthoredGrantsFile(dir).load();
    expect(snapshot).toEqual({
      ok: true,
      grants: [
        {
          id: "editor",
          principalId: "principal-fictional",
          namespaces: ["research"],
          operations: ["get", "list", "create"],
          revoked: false,
        },
        {
          id: "editor-agent",
          principalId: "principal-fictional",
          agent: {
            issuer: "https://host.example.com",
            person: "maya.reeves@example.com",
            agent: "instance:agent-one",
          },
          namespaces: ["research"],
          operations: ["get"],
          expiresAt: 1_900_000_000_000,
          revoked: false,
        },
      ],
    });
  });

  it("reads the file again on every load, so a revocation applies at once", () => {
    writeGrants(validFile);
    const file = new AuthoredGrantsFile(dir);
    expect(file.load().ok).toBe(true);
    writeGrants({
      ...validFile,
      grants: validFile.grants.map((grant) => ({ ...grant, revoked: true })),
    });
    const snapshot = file.load();
    expect(snapshot.ok && snapshot.grants.every((grant) => grant.revoked)).toBe(true);
  });

  it.skipIf(!posix)("refuses a file writable by group or others", () => {
    writeGrants(validFile, 0o620);
    expect(new AuthoredGrantsFile(dir).load()).toEqual({
      ok: false,
      reason: "writable-by-others",
    });
    writeGrants(validFile, 0o602);
    expect(new AuthoredGrantsFile(dir).load()).toEqual({
      ok: false,
      reason: "writable-by-others",
    });
  });

  it.skipIf(!posix)("refuses a file another user owns", () => {
    writeGrants(validFile);
    const otherUid = (process.getuid?.() ?? 0) + 1;
    expect(new AuthoredGrantsFile(dir, otherUid).load()).toEqual({
      ok: false,
      reason: "not-owner",
    });
  });

  it.skipIf(!posix)("refuses a symlink in the file's place", () => {
    const target = join(dir, "elsewhere.json");
    writeFileSync(target, JSON.stringify(validFile));
    chmodSync(target, 0o600);
    symlinkSync(target, join(dir, AUTHORED_GRANTS_FILE));
    expect(new AuthoredGrantsFile(dir).load()).toEqual({ ok: false, reason: "not-a-file" });
  });

  it("refuses a file that is too large", () => {
    writeGrants(" ".repeat(256 * 1024 + 1));
    expect(new AuthoredGrantsFile(dir).load()).toEqual({ ok: false, reason: "too-large" });
  });
});

describe("authored grants format", () => {
  it.each([
    ["malformed JSON", "{"],
    ["a wrong version", JSON.stringify({ version: 2, grants: [] })],
    ["an unknown top-level key", JSON.stringify({ ...validFile, everyone: true })],
    [
      "an unknown grant key",
      JSON.stringify({ version: 1, grants: [{ ...validFile.grants[0], owner: true }] }),
    ],
    [
      "an invalid namespace",
      JSON.stringify({
        version: 1,
        grants: [{ ...validFile.grants[0], namespaces: ["Research"] }],
      }),
    ],
    [
      "a wildcard namespace",
      JSON.stringify({ version: 1, grants: [{ ...validFile.grants[0], namespaces: ["*"] }] }),
    ],
    [
      "an unknown operation",
      JSON.stringify({ version: 1, grants: [{ ...validFile.grants[0], operations: ["delete"] }] }),
    ],
    [
      "no operations",
      JSON.stringify({ version: 1, grants: [{ ...validFile.grants[0], operations: [] }] }),
    ],
    [
      "no namespaces",
      JSON.stringify({ version: 1, grants: [{ ...validFile.grants[0], namespaces: [] }] }),
    ],
    [
      "an untrusted issuer",
      JSON.stringify({
        version: 1,
        grants: [
          {
            ...validFile.grants[1],
            agent: { ...validFile.grants[1]!.agent, issuer: "http://host.example.com" },
          },
        ],
      }),
    ],
    [
      "an agent the host would never name",
      JSON.stringify({
        version: 1,
        grants: [
          { ...validFile.grants[1], agent: { ...validFile.grants[1]!.agent, agent: "agent-one" } },
        ],
      }),
    ],
    [
      "a duplicate grant id",
      JSON.stringify({ version: 1, grants: [validFile.grants[0], validFile.grants[0]] }),
    ],
  ])("refuses the whole file on %s", (_label, text) => {
    expect(parseAuthoredGrants(text)).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("authored grants for the graph", () => {
  it("accepts graph, link and unlink only where a grant lists them", () => {
    const parsed = parseAuthoredGrants(
      JSON.stringify({
        version: 1,
        grants: [
          { ...validFile.grants[0], operations: ["get", "graph", "link", "unlink"] },
          { ...validFile.grants[1], operations: ["get"] },
        ],
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.grants[0]!.operations).toEqual(["get", "graph", "link", "unlink"]);
    expect(parsed.grants[1]!.operations).toEqual(["get"]);
  });

  it("gives an existing grants file none of the new operations", () => {
    const parsed = parseAuthoredGrants(JSON.stringify(validFile));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    for (const grant of parsed.grants)
      for (const op of ["graph", "link", "unlink"]) expect(grant.operations).not.toContain(op);
  });
});
