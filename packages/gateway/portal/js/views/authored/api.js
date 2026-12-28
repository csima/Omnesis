// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

// The portal's client for owner-authored decision records. It speaks only the
// two versioned, owner-only endpoints the gateway mounts when it boots with
// the authored module on; the session cookie and CSRF header come from
// `apiFetch`, exactly as for every other same-origin write.

import { apiFetch } from "../../api.js";

export const AUTHORED_QUERY_PATH = "/api/authored/v1/query";
export const AUTHORED_COMMAND_PATH = "/api/authored/v1/command";

const CODE_KINDS = {
  AUTHORED_CONFLICT: "conflict",
  AUTHORED_INVALID: "invalid",
  AUTHORED_NOT_FOUND: "notFound",
  AUTHORED_FORBIDDEN: "forbidden",
};
const STATUS_KINDS = { 409: "conflict", 400: "invalid", 404: "notFound", 403: "forbidden" };

/** A failed authored call, with one `kind` the editor decides on. */
export class AuthoredError extends Error {
  constructor(kind, { status = null, code = null, serverMessage = null } = {}) {
    super(serverMessage || code || kind);
    this.name = "AuthoredError";
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.serverMessage = serverMessage;
  }

  /** Whether resending the same command (same requestId) is the right retry. */
  get retryable() {
    return this.kind === "network" || this.kind === "server";
  }
}

/**
 * Classify a failed response. The public code wins, whether it arrives in
 * `code` or inside the message; the status decides when no code is present.
 * A 404 that is not the module's own (no code, not JSON) means the routes are
 * not mounted — the feature is off, not a missing record.
 */
export function classifyAuthoredFailure(status, envelope) {
  const code = typeof envelope?.code === "string" ? envelope.code : null;
  const message = typeof envelope?.error === "string"
    ? envelope.error
    : typeof envelope?.message === "string" ? envelope.message : null;
  const known = [code, message].map((value) => {
    if (!value) return null;
    const match = Object.keys(CODE_KINDS).find((key) => value.includes(key));
    return match ?? null;
  }).find(Boolean);
  if (known) return { kind: CODE_KINDS[known], code: known, serverMessage: message };
  if (status === 404 && !envelope) return { kind: "unavailable", code, serverMessage: message };
  if (STATUS_KINDS[status]) return { kind: STATUS_KINDS[status], code, serverMessage: message };
  if (status >= 500) return { kind: "server", code, serverMessage: message };
  return { kind: "unexpected", code, serverMessage: message };
}

async function post(path, body, { signal } = {}) {
  let res;
  try {
    res = await apiFetch(path, { method: "POST", body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new AuthoredError("network");
  }
  let text = "";
  try { text = await res.text(); } catch { /* body unreadable */ }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) {
    const failure = classifyAuthoredFailure(res.status, json && typeof json === "object" ? json : null);
    throw new AuthoredError(failure.kind, { status: res.status, ...failure });
  }
  if (!json || typeof json !== "object") throw new AuthoredError("unexpected", { status: res.status });
  return json;
}

function requirePage(page) {
  if (!isAuthoredPage(page)) throw new AuthoredError("unexpected");
  return page;
}

/** Whether a value has the AuthoredPage shape the contract promises. */
export function isAuthoredPage(page) {
  return Boolean(page) && typeof page === "object"
    && typeof page.id === "string" && typeof page.namespace === "string"
    && typeof page.slug === "string" && typeof page.title === "string"
    && typeof page.markdown === "string" && Number.isInteger(page.revision)
    && typeof page.archived === "boolean"
    && typeof page.createdAt === "number" && typeof page.updatedAt === "number";
}

/** Every record the owner can see, archived ones included. */
export async function listAuthored({ namespace, signal } = {}) {
  const json = await post(AUTHORED_QUERY_PATH, { op: "list", ...(namespace ? { namespace } : {}) }, { signal });
  if (!Array.isArray(json.pages)) throw new AuthoredError("unexpected");
  return json.pages.filter(isAuthoredPage);
}

/** One record at its current revision. */
export async function getAuthored(id, { signal } = {}) {
  const json = await post(AUTHORED_QUERY_PATH, { op: "get", id }, { signal });
  return requirePage(json.page);
}

/**
 * Every revision of one record, newest first. The owner's history also says
 * who saved each revision (`actorId`) and why (`reason`); each is kept only
 * when it is a string, and left out otherwise.
 */
export async function historyAuthored(id, { signal } = {}) {
  const json = await post(AUTHORED_QUERY_PATH, { op: "history", id }, { signal });
  if (!Array.isArray(json.pages)) throw new AuthoredError("unexpected");
  return json.pages.filter(isAuthoredPage).map(({ actorId, reason, ...page }) => ({
    ...page,
    ...(typeof actorId === "string" ? { actorId } : {}),
    ...(typeof reason === "string" ? { reason } : {}),
  }));
}

/** Send one command; the caller owns `requestId` so a retry can replay it. */
export async function commandAuthored(command) {
  const json = await post(AUTHORED_COMMAND_PATH, command);
  return { page: requirePage(json.page), replayed: json.replayed === true };
}

/**
 * Whether this gateway serves authored records to the signed-in owner. One
 * owner-only capability query, which the gateway answers without reading
 * any record: only a 200 with a capability description shows the editor.
 * Any failure, the unmounted route included, keeps it hidden.
 */
export async function probeAuthored() {
  try {
    const res = await apiFetch(AUTHORED_QUERY_PATH, { method: "POST", body: JSON.stringify({ op: "capabilities" }) });
    if (!res.ok) return false;
    const json = await res.json().catch(() => null);
    const capabilities = json?.capabilities;
    return Boolean(capabilities) && typeof capabilities === "object" && Number.isInteger(capabilities.version);
  } catch {
    return false;
  }
}
