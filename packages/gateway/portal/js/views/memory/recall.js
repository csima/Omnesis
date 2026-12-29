// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Recall on the Memory and Journal pages (opt-in: the gateway mounts recall
 * only when it boots with OMNESIS_AUTHORED=1 and OMNESIS_AUTHORED_RECALL=1,
 * and every panel here renders nothing until recall's own capability query
 * answers).
 *
 * Four panels, each mounted in one of the Memory page's slots:
 *
 *   memory.search       search Memory, the Journal and sources together; a
 *                       result opens where it lives, shows the version it
 *                       came from and whether that version still stands,
 *                       and can be suggested as a memory.
 *   memory.suggestions  suggested memories with their evidence; the owner
 *                       accepts one (with edits) or rejects it. A suggestion
 *                       whose evidence changed cannot be accepted.
 *   memory.record       where a memory came from, when it was accepted from
 *                       a suggestion, with its evidence checked again.
 *   journal.daily       the daily recap: off until the owner turns it on;
 *                       when on, opening a finished day writes its recap if
 *                       it is missing, once.
 *
 * Everything the owner reads here is private, so a panel never shows an
 * answer to a question it no longer asks: each stream of requests lets only
 * its newest answer through, a changed day or record clears what was shown
 * before the new answer arrives, and nothing is kept once a panel unmounts.
 * Text from records and sources is always rendered as text.
 */

import { html } from "htm/preact";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "preact/hooks";

import { t } from "../../lib/i18n.js";
import { formatDate, formatNumber, formatTime } from "../../lib/locale-format.js";
import { isPlainNavigation, plainNavigation } from "../../lib/navigation.js";
import { useVisiblePoll } from "../../lib/use-visible-poll.js";
import { AuthoredError } from "../authored/api.js";
import { createRetryIntent, newRequestId } from "../authored/model.js";
import {
  acceptProposal,
  dailyStatus,
  listProposals,
  proposeMemory,
  recallCapabilities,
  recallEvidence,
  recallSettings,
  rejectProposal,
  runDigest,
  saveRecallSettings,
  searchRecall,
} from "./recall-api.js";
import {
  PROPOSAL_MARKDOWN_MAX,
  PROPOSAL_TITLE_MAX,
  REJECT_REASON_MAX,
  acceptCommand,
  acceptedEvidence,
  bareRef,
  browserTimeZone,
  canAccept,
  canReject,
  createLatest,
  dayIn,
  draftFromHit,
  evidenceSummary,
  groupProposals,
  isAbort,
  isCitable,
  openTarget,
  proposalDraftProblems,
  proposeCommand,
  recallFeatures,
  recapWindow,
  recordProvenance,
  refKey,
  searchRequest,
} from "./recall-model.js";

const SEARCH_DEBOUNCE_MS = 300;
// While Memory is visible, how often suggestions are read again, so evidence
// that changed elsewhere shows as changed before the owner accepts.
const SUGGESTIONS_POLL_MS = 60_000;
const PROPOSALS_LIMIT = 100;
const MEMORY_HREF = "/portal/memory";

// ── what recall offers this session ─────────────────────────────────

let featuresPromise = null;

/**
 * Recall's features for this page load, read once. A failed read is not
 * kept, so the next panel to mount asks again.
 */
function loadRecallFeatures() {
  if (!featuresPromise) {
    featuresPromise = recallCapabilities()
      .then((capabilities) => {
        const features = recallFeatures(capabilities);
        if (!features) featuresPromise = null;
        return features;
      })
      .catch(() => {
        featuresPromise = null;
        return null;
      });
  }
  return featuresPromise;
}

/** Forget what recall offers (tests, and a session that changed owner). */
export function resetRecallFeatures() {
  featuresPromise = null;
}

/** Undefined while asking, null when recall is not served, else its features. */
function useRecallFeatures() {
  const [features, setFeatures] = useState(undefined);
  useEffect(() => {
    let alive = true;
    loadRecallFeatures().then((value) => { if (alive) setFeatures(value); });
    return () => { alive = false; };
  }, []);
  return features;
}

// ── panels tell each other when recall wrote something ──────────────

const changeListeners = new Set();

/** Tell every mounted recall panel that suggestions or the Journal changed. */
export function announceRecallChange() {
  for (const listener of [...changeListeners]) listener();
}

function useRecallChanges(listener) {
  const ref = useRef(listener);
  ref.current = listener;
  useEffect(() => {
    const wrapped = () => ref.current();
    changeListeners.add(wrapped);
    return () => changeListeners.delete(wrapped);
  }, []);
}

/** One stream of requests whose older answers never reach the screen. */
function useLatest() {
  const ref = useRef(null);
  if (!ref.current) ref.current = createLatest();
  useEffect(() => () => ref.current.cancel(), []);
  return ref.current;
}

/** One polite announcement region per panel, re-spoken on each new message. */
function useAnnouncer() {
  const [message, setMessage] = useState({ text: "", id: 0 });
  const announce = useCallback((text) => setMessage((prev) => ({ text, id: prev.id + 1 })), []);
  const region = html`<p class="sr-only" role="status" aria-live="polite" key=${message.id}>${message.text}</p>`;
  return [announce, region];
}

// ── sentences ───────────────────────────────────────────────────────

/** A sentence for a failed call; the gateway's own words appear only as detail. */
function recallFailureText(error, { action = "load" } = {}) {
  const kind = error instanceof AuthoredError ? error.kind : "unexpected";
  switch (kind) {
    case "network": return action === "save" ? t("recall.error.networkSave") : t("recall.error.network");
    case "server": return action === "save" ? t("recall.error.serverSave") : t("recall.error.server");
    case "forbidden": return t("recall.error.forbidden");
    case "notFound": return t("recall.error.notFound");
    case "invalid": return error.serverMessage
      ? t("recall.error.invalidDetail", { detail: error.serverMessage })
      : t("recall.error.invalid");
    case "conflict": return t("recall.error.conflict");
    case "unavailable": return t("recall.error.unavailable");
    default: return t("recall.error.unexpected");
  }
}

/** Params for a plural entry: `count` picks the form, `{number}` shows it localized. */
function counted(count) {
  return { count, number: formatNumber(count) };
}

function when(ms) {
  return t("recall.when", { date: formatDate(ms, { year: "numeric", month: "short", day: "numeric" }), time: formatTime(ms) });
}

function dayLabel(day) {
  const [y, m, d] = day.split("-").map(Number);
  return formatDate(new Date(y, m - 1, d, 12), { year: "numeric", month: "long", day: "numeric", weekday: "long" });
}

const KIND_KEYS = new Set(["fact", "preference", "note", "person", "company", "commitment", "decision", "journal"]);
function kindLabel(kind) {
  return t(KIND_KEYS.has(kind) ? `recall.kind.${kind}` : "recall.kind.other");
}

function OpenLink({ target, onOpen, label }) {
  if (!target) return null;
  const click = target.kind === "memory" && onOpen
    ? (event) => {
      if (!isPlainNavigation(event)) return;
      event.preventDefault();
      onOpen(target.id);
    }
    : plainNavigation(target.href);
  return html`<a class="btn-tiny recall-open" href=${target.href} onClick=${click}>${label ?? t("recall.open")}</a>`;
}

const EVIDENCE_MARKS = { current: "✓", changed: "!", withdrawn: "×" };

/** One piece of evidence: where it is, whether it still reads as cited, and a way to open it. */
function EvidenceItem({ item, onOpen }) {
  const target = item.status === "withdrawn" ? null : openTarget(item);
  const where = item.source === "authored"
    ? t("recall.evidence.authored", { revision: formatNumber(item.revision) })
    : t("recall.evidence.document");
  // A withdrawn item's title is not shown: it may be what was withdrawn.
  const title = item.status === "withdrawn" ? "" : item.title;
  const status = t(`recall.evidence.status.${item.status}`);
  return html`<li class=${`recall-evidence-item ${item.status}`}>
    <span class="recall-evidence-mark" aria-hidden="true">${EVIDENCE_MARKS[item.status]}</span>
    <span class="recall-evidence-text">
      <span class="recall-evidence-title">${title || where}</span>
      <span class="recall-evidence-meta">${title ? `${status} · ${where}` : status}</span>
    </span>
    <${OpenLink} target=${target} onOpen=${onOpen} />
  </li>`;
}

function EvidenceList({ evidence, onOpen, label }) {
  if (!evidence.length) return html`<p class="recall-muted">${t("recall.evidence.none")}</p>`;
  return html`<ul class="recall-evidence" aria-label=${label ?? t("recall.evidence.label")}>
    ${evidence.map((item) => html`<${EvidenceItem} key=${refKey(item)} item=${item} onOpen=${onOpen} />`)}
  </ul>`;
}

function KindSelect({ id, value, kinds, onChange, disabled }) {
  return html`<select id=${id} value=${value} disabled=${disabled} onChange=${(event) => onChange(event.currentTarget.value)}>
    ${kinds.map((kind) => html`<option key=${kind} value=${kind}>${kindLabel(kind)}</option>`)}
  </select>`;
}

/**
 * The fields of a suggestion: its kind, title and text. Used to suggest a
 * memory from a result and to edit a suggestion before accepting it.
 */
function DraftFields({ draft, setDraft, problems, kinds, disabled, idBase }) {
  const field = (name) => `${idBase}-${name}`;
  const error = (name) => (problems[name]
    ? html`<span class="recall-field-error" id=${`${field(name)}-error`}>${t(problems[name], { max: name === "title" ? PROPOSAL_TITLE_MAX : PROPOSAL_MARKDOWN_MAX })}</span>`
    : null);
  return html`<div class="recall-fields">
    <label class="recall-field recall-field-kind" for=${field("kind")}>
      <span>${t("recall.field.kind")}</span>
      <${KindSelect} id=${field("kind")} value=${draft.kind} kinds=${kinds} disabled=${disabled} onChange=${(kind) => setDraft({ ...draft, kind })} />
      ${error("kind")}
    </label>
    <label class="recall-field recall-field-title" for=${field("title")}>
      <span>${t("recall.field.title")}</span>
      <input id=${field("title")} type="text" value=${draft.title} maxlength=${PROPOSAL_TITLE_MAX} disabled=${disabled}
        aria-invalid=${problems.title ? "true" : undefined} aria-describedby=${problems.title ? `${field("title")}-error` : undefined}
        onInput=${(event) => setDraft({ ...draft, title: event.currentTarget.value })} />
      ${error("title")}
    </label>
    <label class="recall-field recall-field-text" for=${field("text")}>
      <span>${t("recall.field.text")}</span>
      <textarea id=${field("text")} rows="3" value=${draft.markdown} maxlength=${PROPOSAL_MARKDOWN_MAX} disabled=${disabled}
        aria-invalid=${problems.markdown ? "true" : undefined} aria-describedby=${problems.markdown ? `${field("text")}-error` : undefined}
        onInput=${(event) => setDraft({ ...draft, markdown: event.currentTarget.value })}></textarea>
      ${error("markdown")}
    </label>
  </div>`;
}

// ── memory.search ───────────────────────────────────────────────────

function hitDate(hit) {
  if (hit.occurredOn) return dayLabel(hit.occurredOn);
  return formatDate(hit.updatedAt, { year: "numeric", month: "short", day: "numeric" });
}

/** Suggest a memory backed by one result; the owner reviews it under Suggestions. */
function ProposeForm({ hit, kinds, onDone, onCancel, announce }) {
  const idBase = useId();
  const [draft, setDraft] = useState(() => draftFromHit(hit));
  const [problems, setProblems] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const intent = useRef(createRetryIntent());

  const submit = async (event) => {
    event.preventDefault();
    const found = proposalDraftProblems(draft, { requireMarkdown: false });
    setProblems(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setError(null);
    const command = intent.current.prepare(proposeCommand(draft, hit));
    try {
      await proposeMemory(command);
      intent.current.settle(false);
      announce(t("recall.propose.done"));
      announceRecallChange();
      onDone();
    } catch (err) {
      intent.current.settle(err instanceof AuthoredError && err.retryable);
      setError(err);
      announce(recallFailureText(err, { action: "save" }));
    } finally {
      setBusy(false);
    }
  };

  return html`<form class="recall-propose" onSubmit=${submit} aria-label=${t("recall.propose.label")}>
    <p class="recall-muted">${t("recall.propose.lede")}</p>
    <${DraftFields} draft=${draft} setDraft=${setDraft} problems=${problems} kinds=${kinds} disabled=${busy} idBase=${idBase} />
    ${error ? html`<p class="recall-field-error" role="alert">${recallFailureText(error, { action: "save" })}</p>` : null}
    <div class="recall-actions">
      <button type="submit" class="btn-primary" disabled=${busy}>${busy ? t("recall.propose.saving") : t("recall.propose.save")}</button>
      <button type="button" class="btn-secondary" disabled=${busy} onClick=${onCancel}>${t("recall.cancel")}</button>
    </div>
  </form>`;
}

/** The selected result: the version it came from, whether that still stands, and what to do with it. */
function HitDetail({ hit, features, onOpen, announce, id }) {
  const latest = useLatest();
  const [evidence, setEvidence] = useState(null);
  const [error, setError] = useState(null);
  const [proposing, setProposing] = useState(false);
  const [proposed, setProposed] = useState(false);
  const key = refKey(hit.ref);

  const check = useCallback(() => {
    setEvidence(null);
    setError(null);
    if (!features.evidence) return;
    const ticket = latest.begin();
    recallEvidence([bareRef(hit.ref)], { signal: ticket.signal })
      .then(([item]) => { if (ticket.current()) setEvidence(item); })
      .catch((err) => { if (ticket.current() && !isAbort(err)) setError(err); });
  }, [key, features.evidence]);

  useEffect(() => {
    setProposing(false);
    setProposed(false);
    check();
  }, [check]);

  const target = openTarget(hit, hit.scope);
  const current = evidence?.status === "current";
  const citable = isCitable(hit);
  const where = hit.ref.source === "authored"
    ? t("recall.evidence.authored", { revision: formatNumber(hit.ref.revision) })
    : t("recall.evidence.document");

  return html`<div class="recall-detail" id=${id}>
    <p class="recall-detail-where">${where}</p>
    ${features.evidence
      ? evidence
        ? html`<p class=${`recall-detail-status ${evidence.status}`}>
            <span aria-hidden="true">${EVIDENCE_MARKS[evidence.status]} </span>${t(`recall.hit.status.${evidence.status}`)}
          </p>`
        : error
          ? html`<p class="recall-field-error" role="alert">${recallFailureText(error)} <button type="button" class="btn-tiny" onClick=${check}>${t("recall.retry")}</button></p>`
          : html`<p class="recall-muted">${t("recall.hit.checking")}</p>`
      : null}
    ${!citable ? html`<p class="recall-muted">${t("recall.hit.notCitable")}</p>` : null}
    ${proposed ? html`<p class="recall-notice success" role="status">${t("recall.propose.done")}</p>` : null}
    ${proposing
      ? html`<${ProposeForm} hit=${hit} kinds=${features.kinds} announce=${announce}
          onDone=${() => { setProposing(false); setProposed(true); }} onCancel=${() => setProposing(false)} />`
      : html`<div class="recall-actions">
          <${OpenLink} target=${target} onOpen=${onOpen} />
          ${features.propose && citable && current && !proposed && features.kinds.length
            ? html`<button type="button" class="btn-tiny" onClick=${() => setProposing(true)}>${t("recall.hit.suggest")}</button>`
            : null}
        </div>`}
  </div>`;
}

function RecallSearch({ features, onOpen }) {
  const inputId = useId();
  const detailBase = useId();
  const latest = useLatest();
  const [announce, region] = useAnnouncer();
  const [text, setText] = useState("");
  const [scopes, setScopes] = useState(() => [...features.scopes]);
  const [state, setState] = useState({ status: "idle" });
  const [selected, setSelected] = useState(null);
  const timer = useRef(null);

  const run = useCallback((value, chosen) => {
    clearTimeout(timer.current);
    const request = searchRequest({ text: value, scopes: chosen }, features);
    if (!request) {
      latest.cancel();
      setState({ status: "idle" });
      setSelected(null);
      return;
    }
    const ticket = latest.begin();
    setState((prev) => ({ ...prev, status: "loading", error: null }));
    searchRecall(request, { signal: ticket.signal })
      .then((result) => {
        if (!ticket.current()) return;
        setState({ status: "done", text: request.text, ...result });
        setSelected((key) => (result.hits.some((hit) => refKey(hit.ref) === key) ? key : null));
        announce(t("recall.search.count", counted(result.hits.length)));
        if (result.daily) announceRecallChange();
      })
      .catch((error) => {
        if (!ticket.current() || isAbort(error)) return;
        // A failed search shows no results rather than the previous query's.
        setState({ status: "error", error });
        setSelected(null);
        announce(recallFailureText(error));
      });
  }, [features, latest, announce]);

  useEffect(() => {
    clearTimeout(timer.current);
    if (!text.trim()) { run("", scopes); return undefined; }
    timer.current = setTimeout(() => run(text, scopes), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer.current);
  }, [text, scopes, run]);

  const toggleScope = (scope) => setScopes((prev) => (prev.includes(scope)
    ? prev.filter((value) => value !== scope)
    : features.scopes.filter((value) => value === scope || prev.includes(value))));

  const hits = state.hits ?? [];
  const sourcesSkipped = state.status === "done" && state.sources?.sources === "unavailable";

  return html`<section class="recall-search" aria-label=${t("recall.search.label")} aria-busy=${state.status === "loading" ? "true" : "false"}>
    <form role="search" class="recall-search-form" onSubmit=${(event) => { event.preventDefault(); run(text, scopes); }}>
      <label class="sr-only" for=${inputId}>${t("recall.search.inputLabel")}</label>
      <input id=${inputId} type="search" class="recall-search-input" value=${text} maxlength=${features.limits.text}
        placeholder=${t("recall.search.placeholder")} autocomplete="off"
        onInput=${(event) => setText(event.currentTarget.value)}
        onKeyDown=${(event) => { if (event.key === "Escape" && text) { event.preventDefault(); setText(""); } }} />
      <button type="submit" class="btn-secondary">${t("recall.search.submit")}</button>
      ${features.scopes.length > 1
        ? html`<fieldset class="recall-scopes">
            <legend class="sr-only">${t("recall.search.scopesLabel")}</legend>
            ${features.scopes.map((scope) => html`<label key=${scope} class=${`recall-scope${scopes.includes(scope) ? " on" : ""}`}>
              <input type="checkbox" checked=${scopes.includes(scope)} onChange=${() => toggleScope(scope)} />
              <span>${t(`recall.scope.${scope}`)}</span>
            </label>`)}
          </fieldset>`
        : null}
    </form>
    ${region}
    ${!scopes.length ? html`<p class="recall-muted">${t("recall.search.noScope")}</p>` : null}
    ${state.status === "error"
      ? html`<div class="privacy-banner error" role="alert">
          <span>${recallFailureText(state.error)}</span>
          <button type="button" class="btn-tiny" onClick=${() => run(text, scopes)}>${t("recall.retry")}</button>
        </div>`
      : null}
    ${sourcesSkipped ? html`<p class="recall-notice warning">${t("recall.search.sourcesUnavailable")}</p>` : null}
    ${state.status === "done" && !hits.length
      ? html`<p class="recall-muted recall-empty">${t("recall.search.empty", { text: state.text })}</p>`
      : null}
    ${hits.length
      ? html`<ul class="recall-results" aria-label=${t("recall.search.resultsLabel")}>
          ${hits.map((hit, index) => {
            const key = refKey(hit.ref);
            const open = key === selected;
            const detailId = `${detailBase}-${index}`;
            return html`<li key=${key} class=${`recall-hit${open ? " selected" : ""}`}>
              <button type="button" class="recall-hit-select" aria-expanded=${open ? "true" : "false"} aria-controls=${open ? detailId : undefined}
                onClick=${() => setSelected(open ? null : key)}>
                <span class="recall-hit-head">
                  <span class=${`recall-badge scope-${hit.scope}`}>${t(`recall.scope.${hit.scope}`)}</span>
                  ${hit.kind ? html`<span class="recall-badge">${kindLabel(hit.kind)}</span>` : null}
                  <span class="recall-hit-date">${hitDate(hit)}</span>
                </span>
                <span class="recall-hit-title">${hit.title || t("recall.evidence.untitled")}</span>
                ${hit.snippet ? html`<span class="recall-hit-snippet">${hit.snippet}</span>` : null}
              </button>
              ${open ? html`<${HitDetail} id=${detailId} hit=${hit} features=${features} onOpen=${onOpen} announce=${announce} />` : null}
            </li>`;
          })}
        </ul>`
      : null}
  </section>`;
}

/** Slot `memory.search`: recall's search, or nothing where recall is not served. */
export function RecallSearchPanel({ onOpen }) {
  const features = useRecallFeatures();
  if (!features?.search) return null;
  return html`<${RecallSearch} features=${features} onOpen=${onOpen} />`;
}

// ── memory.suggestions ──────────────────────────────────────────────

function AcceptForm({ proposal, kinds, onAccepted, onConflict, onCancel, announce }) {
  const idBase = useId();
  const [draft, setDraft] = useState({ kind: proposal.kind, title: proposal.title, markdown: proposal.markdown });
  const [problems, setProblems] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const intent = useRef(createRetryIntent());
  const offered = kinds.includes(proposal.kind) ? kinds : [proposal.kind, ...kinds];

  const submit = async (event) => {
    event.preventDefault();
    const found = proposalDraftProblems(draft);
    setProblems(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setError(null);
    const command = intent.current.prepare(acceptCommand(proposal, draft));
    try {
      const result = await acceptProposal(command);
      intent.current.settle(false);
      onAccepted(result);
    } catch (err) {
      intent.current.settle(err instanceof AuthoredError && err.retryable);
      if (err instanceof AuthoredError && err.kind === "conflict") {
        onConflict();
        return;
      }
      setError(err);
      announce(recallFailureText(err, { action: "save" }));
    } finally {
      setBusy(false);
    }
  };

  return html`<form class="recall-accept" onSubmit=${submit} aria-label=${t("recall.accept.label")}>
    <${DraftFields} draft=${draft} setDraft=${setDraft} problems=${problems} kinds=${offered} disabled=${busy} idBase=${idBase} />
    <p class="recall-muted">${t("recall.accept.hint")}</p>
    ${error ? html`<p class="recall-field-error" role="alert">${recallFailureText(error, { action: "save" })}</p>` : null}
    <div class="recall-actions">
      <button type="submit" class="btn-primary" disabled=${busy}>${busy ? t("recall.accept.saving") : t("recall.accept.save")}</button>
      <button type="button" class="btn-secondary" disabled=${busy} onClick=${onCancel}>${t("recall.cancel")}</button>
    </div>
  </form>`;
}

function RejectForm({ proposal, onRejected, onCancel, announce }) {
  const reasonId = useId();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const intent = useRef(createRetryIntent());

  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const trimmed = reason.trim();
    const command = intent.current.prepare({ id: proposal.id, ...(trimmed ? { reason: trimmed } : {}) });
    try {
      const result = await rejectProposal(command);
      intent.current.settle(false);
      onRejected(result);
    } catch (err) {
      intent.current.settle(err instanceof AuthoredError && err.retryable);
      setError(err);
      announce(recallFailureText(err, { action: "save" }));
    } finally {
      setBusy(false);
    }
  };

  return html`<form class="recall-reject" onSubmit=${submit} aria-label=${t("recall.reject.label")}>
    <label class="recall-field" for=${reasonId}>
      <span>${t("recall.reject.reason")}</span>
      <input id=${reasonId} type="text" value=${reason} maxlength=${REJECT_REASON_MAX} disabled=${busy}
        onInput=${(event) => setReason(event.currentTarget.value)} />
    </label>
    ${error ? html`<p class="recall-field-error" role="alert">${recallFailureText(error, { action: "save" })}</p>` : null}
    <div class="recall-actions">
      <button type="submit" class="btn-secondary recall-danger" disabled=${busy}>${busy ? t("recall.reject.saving") : t("recall.reject.confirm")}</button>
      <button type="button" class="btn-secondary" disabled=${busy} onClick=${onCancel}>${t("recall.cancel")}</button>
    </div>
  </form>`;
}

function ProposalCard({ proposal, kinds, onOpen, mode, setMode, onAccepted, onRejected, onConflict, announce }) {
  const summary = evidenceSummary(proposal.evidence);
  const acceptable = canAccept(proposal);
  const noteId = useId();
  const origin = proposal.origin === "daily"
    ? proposal.occurredOn ? t("recall.proposal.fromDay", { day: dayLabel(proposal.occurredOn) }) : t("recall.proposal.fromRecap")
    : t("recall.proposal.fromOwner");
  const accepted = proposal.status === "accepted" && proposal.pageId
    ? { kind: "memory", id: proposal.pageId, href: `${MEMORY_HREF}/${encodeURIComponent(proposal.pageId)}` }
    : null;

  return html`<li class=${`recall-proposal ${proposal.status}`}>
    <div class="recall-proposal-head">
      <span class="recall-badge">${kindLabel(proposal.kind)}</span>
      ${proposal.status !== "pending" ? html`<span class=${`recall-badge status-${proposal.status}`}>${t(`recall.proposal.status.${proposal.status}`)}</span>` : null}
      <span class="recall-proposal-origin">${origin}</span>
    </div>
    <h3 class="recall-proposal-title">${proposal.title}</h3>
    ${proposal.markdown.trim() !== proposal.title.trim() ? html`<p class="recall-proposal-text">${proposal.markdown}</p>` : null}
    <details class="recall-proposal-evidence" open=${!summary.allCurrent && proposal.status !== "accepted" && proposal.status !== "rejected"}>
      <summary>${t("recall.proposal.evidenceCount", counted(summary.total))}${summary.allCurrent ? "" : ` · ${t("recall.proposal.evidenceMoved", counted(summary.changed + summary.withdrawn))}`}</summary>
      <${EvidenceList} evidence=${proposal.evidence} onOpen=${onOpen} />
    </details>
    ${proposal.status === "stale"
      ? html`<p class="recall-notice warning">${t("recall.proposal.staleNote")}</p>`
      : proposal.status === "pending" && !acceptable
        ? html`<p class="recall-notice warning" id=${noteId}>${t("recall.proposal.blockedNote")}</p>`
        : null}
    ${proposal.status === "rejected" && proposal.rejectReason
      ? html`<p class="recall-muted">${t("recall.proposal.rejectReason", { reason: proposal.rejectReason })}</p>`
      : null}
    ${mode === "accept"
      ? html`<${AcceptForm} proposal=${proposal} kinds=${kinds} announce=${announce}
          onAccepted=${onAccepted} onConflict=${onConflict} onCancel=${() => setMode(null)} />`
      : mode === "reject"
        ? html`<${RejectForm} proposal=${proposal} announce=${announce} onRejected=${onRejected} onCancel=${() => setMode(null)} />`
        : html`<div class="recall-actions">
            ${proposal.status === "pending"
              ? html`<button type="button" class="btn-primary" disabled=${!acceptable}
                  aria-describedby=${acceptable ? undefined : noteId} onClick=${() => setMode("accept")}>${t("recall.proposal.accept")}</button>`
              : null}
            ${canReject(proposal)
              ? html`<button type="button" class="btn-secondary" onClick=${() => setMode("reject")}>${proposal.status === "stale" ? t("recall.proposal.dismiss") : t("recall.proposal.reject")}</button>`
              : null}
            ${accepted ? html`<${OpenLink} target=${accepted} onOpen=${onOpen} label=${t("recall.proposal.openMemory")} />` : null}
          </div>`}
  </li>`;
}

function RecallSuggestions({ features, onChanged, onOpen }) {
  const latest = useLatest();
  const [announce, region] = useAnnouncer();
  const [proposals, setProposals] = useState(null);
  const [error, setError] = useState(null);
  const [view, setView] = useState("review");
  const [modes, setModes] = useState({});
  const [notice, setNotice] = useState(null);

  const load = useCallback(() => {
    const ticket = latest.begin();
    listProposals({ limit: PROPOSALS_LIMIT }, { signal: ticket.signal })
      .then((result) => {
        if (!ticket.current()) return;
        setProposals(result.proposals);
        setError(null);
      })
      .catch((err) => {
        if (!ticket.current() || isAbort(err)) return;
        // Keep nothing that might no longer be true: a failed read clears the list.
        setProposals(null);
        setError(err);
      });
  }, [latest]);

  useEffect(() => { load(); }, [load]);
  useVisiblePoll(load, SUGGESTIONS_POLL_MS);
  useRecallChanges(load);

  const groups = useMemo(() => groupProposals(proposals ?? []), [proposals]);
  const shown = view === "review" ? groups.review : groups.decided;
  const setMode = (id, mode) => setModes((prev) => ({ ...prev, [id]: mode }));

  const afterDecision = (id, text, tone, link = null) => {
    setMode(id, null);
    setNotice({ tone, text, link });
    announce(text);
  };

  let body;
  if (error && !proposals) {
    body = html`<div class="privacy-banner error" role="alert">
      <span>${recallFailureText(error)}</span>
      <button type="button" class="btn-tiny" onClick=${load}>${t("recall.retry")}</button>
    </div>`;
  } else if (!proposals) {
    body = html`<p class="recall-muted">${t("recall.suggestions.loading")}</p>`;
  } else if (!shown.length) {
    body = html`<p class="recall-muted recall-empty">${view === "review" ? t("recall.suggestions.empty") : t("recall.suggestions.emptyDecided")}</p>`;
  } else {
    body = html`<ul class="recall-proposals" aria-label=${t("recall.suggestions.listLabel")}>
      ${shown.map((proposal) => html`<${ProposalCard} key=${proposal.id} proposal=${proposal} kinds=${features.kinds}
        onOpen=${onOpen} announce=${announce} mode=${modes[proposal.id] ?? null} setMode=${(mode) => setMode(proposal.id, mode)}
        onAccepted=${({ page }) => {
          afterDecision(proposal.id, t("recall.accept.done", { title: page.title }), "success",
            { kind: "memory", id: page.id, href: `${MEMORY_HREF}/${encodeURIComponent(page.id)}` });
          onChanged?.();
          // Every recall panel reloads on this, this list included.
          announceRecallChange();
        }}
        onRejected=${() => { afterDecision(proposal.id, t("recall.reject.done"), "success"); load(); }}
        onConflict=${() => { afterDecision(proposal.id, t("recall.accept.conflict"), "warning"); load(); }} />`)}
    </ul>`;
  }

  return html`<section class="recall-suggestions" aria-label=${t("recall.suggestions.title")}>
    <div class="recall-section-head">
      <h2>${t("recall.suggestions.title")}${groups.review.length ? html` <span class="recall-count">${formatNumber(groups.review.length)}</span>` : null}</h2>
      <div class="segmented" role="group" aria-label=${t("recall.suggestions.viewLabel")}>
        <button type="button" class=${view === "review" ? "active" : ""} aria-pressed=${view === "review" ? "true" : "false"} onClick=${() => setView("review")}>${t("recall.suggestions.review")}</button>
        <button type="button" class=${view === "decided" ? "active" : ""} aria-pressed=${view === "decided" ? "true" : "false"} onClick=${() => setView("decided")}>${t("recall.suggestions.decided")}</button>
      </div>
    </div>
    ${region}
    ${notice
      ? html`<p class=${`recall-notice ${notice.tone}`} role="status">
          <span>${notice.text}</span>
          ${notice.link ? html` <${OpenLink} target=${notice.link} onOpen=${onOpen} label=${t("recall.proposal.openMemory")} />` : null}
        </p>`
      : null}
    ${error && proposals ? html`<p class="recall-field-error" role="alert">${recallFailureText(error)}</p>` : null}
    ${body}
  </section>`;
}

/** Slot `memory.suggestions`: suggested memories to review, where recall is served. */
export function RecallSuggestionsPanel({ onChanged, onOpen }) {
  const features = useRecallFeatures();
  if (!features?.proposals) return null;
  return html`<${RecallSuggestions} features=${features} onChanged=${onChanged} onOpen=${onOpen} />`;
}

// ── memory.record ───────────────────────────────────────────────────

function RecordProvenance({ page, provenance, features, onOpen }) {
  const latest = useLatest();
  const [refs, setRefs] = useState(null);
  const [evidence, setEvidence] = useState(null);
  const [error, setError] = useState(null);
  const key = `${page.id}@${page.revision}:${provenance.proposalId ?? ""}:${provenance.evidence.map(refKey).join(",")}`;

  const load = useCallback(() => {
    setRefs(null);
    setEvidence(null);
    setError(null);
    const ticket = latest.begin();
    // The page names its proposal; the refs are on that accepted proposal,
    // asked for exactly (by its id and this page), however old it is.
    const lookup = provenance.evidence.length || !provenance.proposalId || !features.proposals
      ? Promise.resolve(provenance.evidence)
      : listProposals({ status: "accepted", id: provenance.proposalId, pageId: page.id, limit: 1 }, { signal: ticket.signal })
        .then(({ proposals }) => acceptedEvidence(proposals, provenance.proposalId, page.id));
    lookup
      .then((found) => {
        if (!ticket.current()) return undefined;
        setRefs(found);
        if (!features.evidence || !found.length) return undefined;
        return recallEvidence(found.slice(0, features.limits.evidence), { signal: ticket.signal })
          .then((items) => { if (ticket.current()) setEvidence(items); });
      })
      .catch((err) => { if (ticket.current() && !isAbort(err)) setError(err); });
  }, [key]);

  useEffect(() => { load(); }, [load]);

  return html`<section class="recall-provenance" aria-label=${t("recall.provenance.label")}>
    <h3>${t("recall.provenance.title")}</h3>
    <p class="recall-muted">${t("recall.provenance.lede")}</p>
    ${error
      ? html`<p class="recall-field-error" role="alert">${recallFailureText(error)} <button type="button" class="btn-tiny" onClick=${load}>${t("recall.retry")}</button></p>`
      : evidence
        ? html`<${EvidenceList} evidence=${evidence} onOpen=${onOpen} />`
        : refs === null
          ? html`<p class="recall-muted">${t("recall.hit.checking")}</p>`
          : !refs.length
            ? provenance.evidenceCount
              ? html`<p class="recall-muted">${t("recall.provenance.unchecked", counted(provenance.evidenceCount))}</p>`
              : html`<p class="recall-muted">${t("recall.evidence.none")}</p>`
            : features.evidence
              ? html`<p class="recall-muted">${t("recall.hit.checking")}</p>`
              : html`<p class="recall-muted">${t("recall.provenance.unchecked", counted(refs.length))}</p>`}
  </section>`;
}

/** Slot `memory.record`: where a memory came from, when recall wrote it. */
export function RecallRecordPanel({ page, onOpen }) {
  const features = useRecallFeatures();
  const provenance = recordProvenance(page);
  if (!features || !provenance) return null;
  return html`<${RecordProvenance} key=${page.id} page=${page} provenance=${provenance} features=${features} onOpen=${onOpen} />`;
}

// ── journal.daily ───────────────────────────────────────────────────

function DailyRecap({ day, entries, features, onChanged }) {
  const settingsStream = useLatest();
  const dailyStream = useLatest();
  const [announce, region] = useAnnouncer();
  const [settings, setSettings] = useState(undefined);
  const [settingsError, setSettingsError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [daily, setDaily] = useState({ day: null });
  const ranFor = useRef(new Set());
  // The Journal may pass a new callback on every render; reading it through
  // a ref keeps a re-render from asking for the day's recap again.
  const changed = useRef(onChanged);
  changed.current = onChanged;
  // The day's entries as the Journal shows them, and the recaps already
  // reloaded for, so a recap the gateway wrote while answering appears once.
  const shown = useRef(entries);
  shown.current = entries;
  const refreshed = useRef(new Set());
  const settingsIntent = useRef(createRetryIntent());

  const loadSettings = useCallback(() => {
    const ticket = settingsStream.begin();
    setSettingsError(null);
    recallSettings({ signal: ticket.signal })
      .then((value) => { if (ticket.current()) setSettings(value); })
      .catch((err) => {
        if (!ticket.current() || isAbort(err)) return;
        setSettings(null);
        setSettingsError(err);
      });
  }, [settingsStream]);

  useEffect(() => { loadSettings(); }, [loadSettings]);

  // The recap's days follow the zone saved with the setting, not this browser's.
  const today = settings?.daily ? dayIn(settings.timeZone) : null;
  const span = !settings?.daily ? null : today ? recapWindow(day, today) : "unknown";

  const loadDaily = useCallback((retry = false) => {
    // A new day never shows the previous day's recap while it loads.
    setDaily({ day, status: "loading" });
    if (!settings?.daily || span !== "recent") { dailyStream.cancel(); return; }
    const ticket = dailyStream.begin();
    const settle = (value) => { if (ticket.current()) setDaily({ day, ...value }); };
    dailyStatus(day, { signal: ticket.signal })
      .then(async (status) => {
        if (!ticket.current()) return;
        // Opening a finished day writes its missing recap, once per visit.
        if (status.status === "missing" && features.digest && !ranFor.current.has(day) && (retry || !ranFor.current.has(`${day}:failed`))) {
          ranFor.current.add(day);
          settle({ status: "writing" });
          let written;
          try {
            written = await runDigest({ requestId: newRequestId(), date: day });
          } catch (err) {
            // A failed write may be tried again, but only when the owner asks.
            ranFor.current.delete(day);
            ranFor.current.add(`${day}:failed`);
            throw err;
          }
          if (!ticket.current()) return;
          settle({ status: "done", value: written });
          if (written.status === "written") {
            announce(t("recall.daily.writtenNow"));
            changed.current?.();
            announceRecallChange();
          }
          return;
        }
        settle({ status: "done", value: status });
        // With the recap on, the gateway may write it while answering this
        // read; ask the Journal to show the new page if it doesn't yet.
        const pageId = status.status === "written" && typeof status.journalPageId === "string" ? status.journalPageId : null;
        if (pageId && Array.isArray(shown.current) && !shown.current.some((entry) => entry?.id === pageId)
          && !refreshed.current.has(`${day}:${pageId}`)) {
          refreshed.current.add(`${day}:${pageId}`);
          changed.current?.();
          announceRecallChange();
        }
      })
      .catch((err) => {
        if (!ticket.current() || isAbort(err)) return;
        settle({ status: "error", error: err });
      });
  }, [day, settings?.daily, span, features.digest, dailyStream, announce]);

  useEffect(() => { loadDaily(); }, [loadDaily]);

  const save = async (on) => {
    setSaving(true);
    setSaveError(null);
    const command = settingsIntent.current.prepare({ daily: on, timeZone: settings?.timeZone && !on ? settings.timeZone : browserTimeZone() });
    try {
      const value = await saveRecallSettings(command);
      settingsIntent.current.settle(false);
      setSettings(value);
      announce(value.daily ? t("recall.daily.turnedOn") : t("recall.daily.turnedOff"));
    } catch (err) {
      settingsIntent.current.settle(err instanceof AuthoredError && err.retryable);
      setSaveError(err);
      announce(recallFailureText(err, { action: "save" }));
    } finally {
      setSaving(false);
    }
  };

  if (settings === undefined && !settingsError) return null;
  if (settingsError) {
    return html`<section class="recall-daily" aria-label=${t("recall.daily.title")}>
      <p class="recall-field-error" role="alert">${recallFailureText(settingsError)} <button type="button" class="btn-tiny" onClick=${loadSettings}>${t("recall.retry")}</button></p>
    </section>`;
  }

  const saveFailure = saveError ? html`<p class="recall-field-error" role="alert">${recallFailureText(saveError, { action: "save" })}</p>` : null;

  if (!settings.daily) {
    return html`<section class="recall-daily off" aria-label=${t("recall.daily.title")}>
      ${region}
      <div class="recall-daily-text">
        <h2>${t("recall.daily.offTitle")}</h2>
        <p class="recall-muted">${t("recall.daily.offBody")}</p>
        ${saveFailure}
      </div>
      <button type="button" class="btn-secondary" disabled=${saving} onClick=${() => save(true)}>${saving ? t("recall.daily.saving") : t("recall.daily.turnOn")}</button>
    </section>`;
  }

  const current = daily.day === day ? daily : { status: "loading" };
  let line;
  if (span === "future") line = html`<p class="recall-muted">${t("recall.daily.future", { timeZone: settings.timeZone })}</p>`;
  else if (span === "old") line = html`<p class="recall-muted">${t("recall.daily.old")}</p>`;
  else if (span === "unknown") line = html`<p class="recall-muted">${t("recall.daily.zoneUnknown", { timeZone: settings.timeZone })}</p>`;
  else if (current.status === "loading") line = html`<p class="recall-muted">${t("recall.daily.checking")}</p>`;
  else if (current.status === "writing") line = html`<p class="recall-muted">${t("recall.daily.writing")}</p>`;
  else if (current.status === "error") {
    line = html`<p class="recall-field-error" role="alert">${recallFailureText(current.error)} <button type="button" class="btn-tiny" onClick=${() => loadDaily(true)}>${t("recall.retry")}</button></p>`;
  } else {
    const value = current.value;
    const suggestions = value.proposalIds.length;
    line = html`<p class="recall-daily-status">
      ${value.status === "written"
        ? value.generatedAt
          ? t("recall.daily.written", { when: when(value.generatedAt), ...counted(value.itemCount) })
          : t("recall.daily.writtenUndated", counted(value.itemCount))
        : t(`recall.daily.state.${value.status}`)}
    </p>
    ${suggestions
      ? html`<p><a href=${MEMORY_HREF} onClick=${plainNavigation(MEMORY_HREF)}>${t("recall.daily.suggestions", counted(suggestions))}</a></p>`
      : null}`;
  }

  return html`<section class="recall-daily on" aria-label=${t("recall.daily.title")}>
    ${region}
    <div class="recall-daily-text">
      <h2>${t("recall.daily.title")}</h2>
      ${line}
      ${saveFailure}
    </div>
    <button type="button" class="btn-tiny" disabled=${saving} onClick=${() => save(false)}>${saving ? t("recall.daily.saving") : t("recall.daily.turnOff")}</button>
  </section>`;
}

/** Slot `journal.daily`: the opt-in daily recap for the day the Journal shows. */
export function RecallDailyPanel({ day, entries, onChanged }) {
  const features = useRecallFeatures();
  if (!features?.daily || !day) return null;
  return html`<${DailyRecap} features=${features} day=${day} entries=${entries} onChanged=${onChanged} />`;
}

// ── mounting ────────────────────────────────────────────────────────

/** The panel each Memory page slot shows. */
export const RECALL_PANELS = Object.freeze({
  "memory.search": RecallSearchPanel,
  "memory.suggestions": RecallSuggestionsPanel,
  "memory.record": RecallRecordPanel,
  "journal.daily": RecallDailyPanel,
});

/**
 * Mount every recall panel through the Memory page's `registerMemorySlot`.
 * Returns a function that removes them again. Registering asks nothing of
 * the gateway: each panel checks recall's capabilities when it first shows.
 */
export function installRecallPanels(register) {
  const removers = Object.entries(RECALL_PANELS).map(([name, panel]) => register(name, panel));
  return () => { for (const remove of removers) if (typeof remove === "function") remove(); };
}
