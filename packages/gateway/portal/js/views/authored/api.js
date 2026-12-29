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

/**
 * A list follows the gateway's `nextCursor` this many times at most; past it
 * the list fails rather than show part of the records as if it were all.
 */
export const AUTHORED_LIST_MAX_REQUESTS = 100;

/**
 * Every record the owner can see, archived ones included. `kind` and
 * `occurredOn` narrow the list on a gateway that advertises typed records
 * (see `authoredCapabilities`); they are sent only when given. The gateway
 * returns at most 1000 records per call and a `nextCursor` when there are
 * more; this follows it until the end. An older gateway sends no cursor and
 * is read in one call, as before. A cursor seen twice, or a list that never
 * ends, fails as `unexpected` instead of looping.
 */
export async function listAuthored({ namespace, kind, occurredOn, signal } = {}) {
  const filters = {
    op: "list",
    ...(namespace ? { namespace } : {}),
    ...(kind ? { kind } : {}),
    ...(occurredOn ? { occurredOn } : {}),
  };
  const pages = [];
  const ids = new Set();
  const cursors = new Set();
  let after;
  for (let call = 0; call < AUTHORED_LIST_MAX_REQUESTS; call++) {
    const json = await post(AUTHORED_QUERY_PATH, after ? { ...filters, after } : filters, { signal });
    if (!Array.isArray(json.pages)) throw new AuthoredError("unexpected");
    for (const page of json.pages) {
      if (!isAuthoredPage(page) || ids.has(page.id)) continue;
      ids.add(page.id);
      pages.push(page);
    }
    const next = json.nextCursor;
    if (next === undefined || next === null) return pages;
    if (typeof next !== "string" || !next || cursors.has(next) || json.pages.length === 0) {
      throw new AuthoredError("unexpected");
    }
    cursors.add(next);
    after = next;
  }
  throw new AuthoredError("unexpected");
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

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Whether a value has the edge shape the graph query promises. */
export function isAuthoredEdge(edge) {
  return Boolean(edge) && typeof edge === "object"
    && typeof edge.fromId === "string" && edge.fromId !== ""
    && typeof edge.toId === "string" && edge.toId !== ""
    && typeof edge.predicate === "string" && edge.predicate !== ""
    && (edge.label == null || typeof edge.label === "string")
    && (edge.validFrom == null || (typeof edge.validFrom === "string" && DAY_RE.test(edge.validFrom)))
    && (edge.validTo == null || (typeof edge.validTo === "string" && DAY_RE.test(edge.validTo)));
}

/**
 * Every relationship that starts or ends at one record, optionally as it
 * stood on a calendar day (`asOf`, YYYY-MM-DD). Edges that do not have the
 * promised shape are dropped rather than shown half-understood.
 */
export async function graphAuthored(id, { asOf, signal } = {}) {
  const json = await post(AUTHORED_QUERY_PATH, { op: "graph", id, ...(asOf ? { asOf } : {}) }, { signal });
  if (!Array.isArray(json.edges)) throw new AuthoredError("unexpected");
  return json.edges.filter(isAuthoredEdge);
}

/**
 * Send a link or unlink command. Both advance the source record's revision;
 * the answer's page is that new revision when the gateway includes one, and
 * null otherwise, so the caller reloads instead of guessing.
 */
export async function relateAuthored(command) {
  if (command?.op !== "link" && command?.op !== "unlink") throw new AuthoredError("invalid");
  const json = await post(AUTHORED_COMMAND_PATH, command);
  return { page: isAuthoredPage(json.page) ? json.page : null, replayed: json.replayed === true };
}

/**
 * Whether this gateway serves authored records to the signed-in owner. One
 * owner-only capability query, which the gateway answers without reading
 * any record: only a 200 with a capability description shows the editor.
 * Any failure, the unmounted route included, keeps it hidden.
 */
export async function probeAuthored() {
  return (await authoredCapabilities()) !== null;
}

/**
 * The owner's capability description, or null when this gateway does not
 * serve authored records to this session. Like `probeAuthored`, any failure
 * is null: what the portal offers beyond the plain editor is read from this
 * description alone (see `views/memory/model.js` → `memoryFeatures`).
 */
export async function authoredCapabilities() {
  try {
    const res = await apiFetch(AUTHORED_QUERY_PATH, { method: "POST", body: JSON.stringify({ op: "capabilities" }) });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    const capabilities = json?.capabilities;
    const valid = Boolean(capabilities) && typeof capabilities === "object" && !Array.isArray(capabilities)
      && Number.isInteger(capabilities.version);
    return valid ? capabilities : null;
  } catch {
    return null;
  }
}
