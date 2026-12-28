// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

// The portal's client for authored recall: scoped search over Memory, the
// Journal and the owner's sources, the evidence behind a result, suggested
// memories the owner reviews, and the opt-in daily recap. It speaks only the
// two owner-only endpoints the gateway mounts when it boots with both
// OMNESIS_AUTHORED=1 and OMNESIS_AUTHORED_RECALL=1, under the portal session
// and its CSRF header (`apiFetch`), and fails the way the authored client
// does, so the same sentences explain the same failures.
//
// Every answer is checked against the published shapes before the portal
// shows it: an item that does not match is dropped, never shown half
// understood, and an answer that does not match at all is an error.

import { apiFetch } from "../../api.js";
import { AuthoredError, classifyAuthoredFailure, isAuthoredPage } from "../authored/api.js";
import {
  isDailyStatus,
  isEvidence,
  isEvidenceRef,
  isProposal,
  isRecallCapabilities,
  isRecallHit,
  isRecallSettings,
} from "./recall-model.js";

export const RECALL_QUERY_PATH = "/api/authored/v1/recall/query";
export const RECALL_COMMAND_PATH = "/api/authored/v1/recall/command";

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
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new AuthoredError("unexpected", { status: res.status });
  return json;
}

function optionalDaily(json) {
  return isDailyStatus(json.daily) ? { daily: json.daily } : {};
}

/**
 * What recall offers this session, or null when the gateway does not serve
 * it (routes not mounted, not the owner, or any other failure). Null hides
 * every recall panel; nothing about the owner's data is read to answer it.
 */
export async function recallCapabilities({ signal } = {}) {
  try {
    const json = await post(RECALL_QUERY_PATH, { op: "capabilities" }, { signal });
    return isRecallCapabilities(json.capabilities) ? json.capabilities : null;
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    return null;
  }
}

/**
 * Search the chosen scopes. `sources` says, per scope, whether it was
 * searched; `daily` is present when this read also wrote a daily recap.
 */
export async function searchRecall({ text, scopes, kind, from, to, limit }, { signal } = {}) {
  const json = await post(RECALL_QUERY_PATH, {
    op: "search",
    text,
    ...(scopes?.length ? { scopes } : {}),
    ...(kind ? { kind } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(limit ? { limit } : {}),
  }, { signal });
  if (!Array.isArray(json.hits)) throw new AuthoredError("unexpected");
  const sources = json.sources && typeof json.sources === "object" && !Array.isArray(json.sources) ? json.sources : {};
  return { hits: json.hits.filter(isRecallHit), sources, ...optionalDaily(json) };
}

/**
 * The evidence `refs` name, as each stands now, in the order asked. An item
 * that does not answer the ref at its position makes the whole answer an
 * error: evidence shown against the wrong ref would mislead.
 */
export async function recallEvidence(refs, { signal } = {}) {
  const clean = refs.filter(isEvidenceRef);
  if (!clean.length) return [];
  const json = await post(RECALL_QUERY_PATH, { op: "evidence", refs: clean }, { signal });
  if (!Array.isArray(json.evidence) || json.evidence.length !== clean.length) throw new AuthoredError("unexpected");
  if (!json.evidence.every(isEvidence)) throw new AuthoredError("unexpected");
  return json.evidence;
}

/** Suggested memories, newest first, optionally of one status; `id` / `pageId` ask for one exactly. */
export async function listProposals({ status, id, pageId, limit } = {}, { signal } = {}) {
  const json = await post(RECALL_QUERY_PATH, {
    op: "proposals",
    ...(status ? { status } : {}),
    ...(id ? { id } : {}),
    ...(pageId ? { pageId } : {}),
    ...(limit ? { limit } : {}),
  }, { signal });
  if (!Array.isArray(json.proposals)) throw new AuthoredError("unexpected");
  return { proposals: json.proposals.filter(isProposal), ...optionalDaily(json) };
}

/** The daily recap's state for one completed day (default: the latest). */
export async function dailyStatus(date, { signal } = {}) {
  const json = await post(RECALL_QUERY_PATH, { op: "daily", ...(date ? { date } : {}) }, { signal });
  if (!isDailyStatus(json.daily)) throw new AuthoredError("unexpected");
  return json.daily;
}

/** Whether the daily recap is on, and the time zone its days follow. */
export async function recallSettings({ signal } = {}) {
  const json = await post(RECALL_QUERY_PATH, { op: "settings" }, { signal });
  if (!isRecallSettings(json.settings)) throw new AuthoredError("unexpected");
  return json.settings;
}

// ── commands: the caller owns `requestId`, so a retry replays ──────────

/** Turn the daily recap on or off. */
export async function saveRecallSettings(command) {
  const json = await post(RECALL_COMMAND_PATH, { op: "settings", ...command });
  if (!isRecallSettings(json.settings)) throw new AuthoredError("unexpected");
  return json.settings;
}

/** Suggest a memory backed by evidence; it waits for the owner's review. */
export async function proposeMemory(command) {
  const json = await post(RECALL_COMMAND_PATH, { op: "propose", ...command });
  if (!isProposal(json.proposal)) throw new AuthoredError("unexpected");
  return { proposal: json.proposal, replayed: json.replayed === true };
}

/**
 * Accept a suggestion, with the owner's edits. A suggestion whose evidence
 * changed in the meantime fails with a conflict and becomes stale.
 */
export async function acceptProposal(command) {
  const json = await post(RECALL_COMMAND_PATH, { op: "accept", ...command });
  if (!isProposal(json.proposal) || !isAuthoredPage(json.page)) throw new AuthoredError("unexpected");
  return { proposal: json.proposal, page: json.page, replayed: json.replayed === true };
}

/** Reject a suggestion; nothing is written to Memory. */
export async function rejectProposal(command) {
  const json = await post(RECALL_COMMAND_PATH, { op: "reject", ...command });
  if (!isProposal(json.proposal)) throw new AuthoredError("unexpected");
  return { proposal: json.proposal, replayed: json.replayed === true };
}

/** Write the recap of one completed day now (idempotent per day). */
export async function runDigest(command) {
  const json = await post(RECALL_COMMAND_PATH, { op: "digest", ...command });
  if (!isDailyStatus(json.daily)) throw new AuthoredError("unexpected");
  return json.daily;
}
