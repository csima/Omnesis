// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Related items: the relationships that start or end at one memory, with a
 * way to add one and to remove one. Shown only where the gateway serves the
 * graph and both link and unlink (`memoryFeatures().graph`).
 *
 * A relationship belongs to the record it starts at: adding or removing one
 * advances that record's revision, so removing a relationship that points
 * here first reads the other record's current revision. A new relationship
 * is visible to the owner only; the gateway's default applies.
 */

import { html } from "htm/preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";

import { ConfirmModal } from "../../components/confirm-modal.js";
import { t } from "../../lib/i18n.js";
import { formatDate } from "../../lib/locale-format.js";
import { plainNavigation } from "../../lib/navigation.js";
import { AuthoredError, getAuthored, graphAuthored, listAuthored, relateAuthored } from "../authored/api.js";
import { failureText } from "../authored/authored.js";
import { createRetryIntent } from "../authored/model.js";
import {
  COMMON_PREDICATES,
  EDGE_LABEL_MAX,
  dayDate,
  edgeFrom,
  edgeKey,
  kindOf,
  linkCommand,
  normalizePredicate,
  rangeProblems,
  unlinkCommand,
} from "./model.js";

const OTHER = "__other";
const PICKER_LIMIT = 50;
const hrefOf = (id) => `/portal/memory/${encodeURIComponent(id)}`;
const dayText = (day) => formatDate(dayDate(day), { year: "numeric", month: "short", day: "numeric" });

/** A relationship's name in words: the owner's label, or the translated common name. */
function predicateText(edge) {
  const label = typeof edge.label === "string" ? edge.label.trim() : "";
  if (COMMON_PREDICATES.includes(edge.predicate) && (!label || label === edge.predicate)) {
    return t(`memory.predicate.${edge.predicate}`);
  }
  return label || edge.predicate.replace(/_/g, " ");
}

/** When a relationship holds, in words; empty when it has no dates. */
function validityText(edge) {
  if (edge.validFrom && edge.validTo) return t("memory.related.between", { from: dayText(edge.validFrom), to: dayText(edge.validTo) });
  if (edge.validFrom) return t("memory.related.since", { from: dayText(edge.validFrom) });
  if (edge.validTo) return t("memory.related.until", { to: dayText(edge.validTo) });
  return "";
}

export function RelatedPanel({ page, announce, onSourceChanged, onStale }) {
  const [edges, setEdges] = useState(null);
  const [error, setError] = useState(null);
  const [records, setRecords] = useState(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const generation = useRef(0);
  const removeRetry = useRef(createRetryIntent());

  const load = useCallback(() => {
    const mine = ++generation.current;
    setError(null);
    graphAuthored(page.id)
      .then((next) => { if (mine === generation.current) setEdges(next); })
      .catch((err) => { if (mine === generation.current) setError(err); });
    // Titles for the picker and for any edge the gateway sent without its other end.
    listAuthored()
      .then((next) => { if (mine === generation.current) setRecords(next); })
      .catch(() => { if (mine === generation.current) setRecords((prev) => prev ?? []); });
  }, [page.id, page.revision]);
  useEffect(() => { load(); return () => { generation.current += 1; }; }, [load]);

  const byId = useMemo(() => new Map((records ?? []).map((record) => [record.id, record])), [records]);
  const titleOf = (edge, otherId) => {
    if (edge.peer && typeof edge.peer.title === "string") return edge.peer.title;
    return byId.get(otherId)?.title ?? t("memory.related.unknownItem");
  };

  const remove = async () => {
    if (!removing || busy) return;
    const edge = removing;
    setBusy(true);
    setNotice(null);
    try {
      const outgoing = edge.fromId === page.id;
      const sourceRevision = outgoing ? page.revision : (await getAuthored(edge.fromId)).revision;
      const command = removeRetry.current.prepare(unlinkCommand(edge, sourceRevision));
      const { page: source } = await relateAuthored(command);
      removeRetry.current.settle(false);
      const message = t("memory.related.removed");
      setNotice({ tone: "success", text: message });
      announce(message);
      if (outgoing) {
        if (source) onSourceChanged(source);
        else onStale();
      } else {
        load();
      }
    } catch (err) {
      removeRetry.current.settle(err instanceof AuthoredError && err.retryable);
      const stale = err instanceof AuthoredError && (err.kind === "conflict" || err.kind === "notFound");
      const text = stale ? t("memory.related.removeStale") : failureText(err, { action: "save" });
      setNotice({ tone: stale ? "warning" : "error", text });
      announce(text);
      if (stale) {
        onStale();
        load();
      }
    } finally {
      setBusy(false);
      setRemoving(null);
    }
  };

  let list;
  if (page.archived) list = html`<p class="authored-hint">${t("memory.related.archived")}</p>`;
  else if (error && !edges) {
    list = html`<div class="privacy-banner error" role="alert">
      <span>${failureText(error)}</span>
      <button type="button" class="btn-tiny" onClick=${load}>${t("memory.related.retry")}</button>
    </div>`;
  } else if (!edges) list = html`<p class="authored-hint" role="status">${t("memory.related.loading")}</p>`;
  else if (!edges.length) list = html`<p class="authored-hint">${t("memory.related.empty")}</p>`;
  else {
    list = html`<ul class="memory-related-list" aria-label=${t("memory.related.listLabel")}>
      ${edges.map((edge) => {
        const { outgoing, otherId } = edgeFrom(edge, page.id);
        const title = titleOf(edge, otherId);
        const validity = validityText(edge);
        return html`<li key=${edgeKey(edge)} class="memory-related-row">
          <span class=${`memory-related-direction ${outgoing ? "out" : "in"}`}>
            ${outgoing ? t("memory.related.outgoing") : t("memory.related.incoming")}
          </span>
          <span class="memory-related-predicate">${predicateText(edge)}</span>
          <a class="memory-related-title" href=${hrefOf(otherId)} onClick=${plainNavigation(hrefOf(otherId))}>${title}</a>
          ${validity ? html`<span class="memory-related-validity">${validity}</span>` : null}
          <button type="button" class="btn-tiny memory-related-remove" disabled=${busy}
            aria-label=${t("memory.related.removeLabel", { title })}
            onClick=${() => setRemoving(edge)}>${t("memory.related.remove")}</button>
        </li>`;
      })}
    </ul>`;
  }

  return html`<section class="memory-related" aria-labelledby="memory-related-heading">
    <div class="memory-related-head">
      <h2 id="memory-related-heading">${t("memory.related.heading")}</h2>
      ${!page.archived && !adding ? html`<button type="button" class="btn-secondary" onClick=${() => { setNotice(null); setAdding(true); }}>
        ${t("memory.related.add")}
      </button>` : null}
    </div>
    ${notice ? html`<div class=${`privacy-banner ${notice.tone}`} role=${notice.tone === "error" ? "alert" : undefined}>${notice.text}</div>` : null}
    ${adding && !page.archived ? html`<${RelateForm}
      page=${page}
      records=${records}
      announce=${announce}
      onDone=${(source, message) => {
        setAdding(false);
        setNotice({ tone: "success", text: message });
        if (source) onSourceChanged(source);
        else onStale();
      }}
      onStale=${() => { onStale(); load(); }}
      onCancel=${() => setAdding(false)} />` : null}
    ${list}
    <${ConfirmModal}
      open=${Boolean(removing)}
      title=${t("memory.related.removeTitle")}
      body=${removing ? t("memory.related.removeBody", { title: titleOf(removing, edgeFrom(removing, page.id).otherId) }) : ""}
      confirmLabel=${busy ? t("memory.related.removing") : t("memory.related.remove")}
      cancelLabel=${t("authored.cancel")}
      confirmDisabled=${busy}
      cancelDisabled=${busy}
      onConfirm=${remove}
      onCancel=${() => setRemoving(null)} />
  </section>`;
}

/** Pick another record, say how it relates, optionally when; then link. */
function RelateForm({ page, records, announce, onDone, onStale, onCancel }) {
  const [find, setFind] = useState("");
  const [toId, setToId] = useState("");
  const [choice, setChoice] = useState(COMMON_PREDICATES[0]);
  const [custom, setCustom] = useState("");
  const [validFrom, setValidFrom] = useState("");
  const [validTo, setValidTo] = useState("");
  const [showProblems, setShowProblems] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const retry = useRef(createRetryIntent());
  const findRef = useRef(null);

  useEffect(() => { findRef.current?.focus(); }, []);

  const candidates = useMemo(() => {
    const words = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (records ?? [])
      .filter((record) => record.id !== page.id && !record.archived)
      .filter((record) => words.every((word) => record.title.toLowerCase().includes(word)))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .slice(0, PICKER_LIMIT);
  }, [records, find, page.id]);
  const chosen = candidates.find((record) => record.id === toId) ? toId : (candidates[0]?.id ?? "");

  const other = choice === OTHER;
  const predicate = other ? normalizePredicate(custom) : choice;
  const range = rangeProblems({ validFrom, validTo });
  const problems = {
    toId: chosen ? null : "memory.related.validation.item",
    predicate: predicate ? null : "memory.related.validation.predicate",
    ...range,
  };
  const invalid = Object.values(problems).some(Boolean);

  const submit = async (event) => {
    event?.preventDefault();
    if (saving) return;
    if (invalid) {
      setShowProblems(true);
      announce(t("authored.validation.fixFields"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const label = other ? custom.trim().slice(0, EDGE_LABEL_MAX) : "";
      const command = retry.current.prepare(linkCommand(page, { toId: chosen, predicate, label, validFrom, validTo }));
      const { page: source } = await relateAuthored(command);
      retry.current.settle(false);
      const title = candidates.find((record) => record.id === chosen)?.title ?? "";
      const message = t("memory.related.added", { title });
      announce(message);
      onDone(source, message);
    } catch (err) {
      retry.current.settle(err instanceof AuthoredError && err.retryable);
      setError(err);
      const text = linkFailureText(err);
      announce(text);
      if (err instanceof AuthoredError && err.kind === "conflict") onStale();
    } finally {
      setSaving(false);
    }
  };

  const fieldError = (key, id) => (showProblems && problems[key]
    ? html`<span class="authored-field-error" id=${id}>${t(problems[key])}</span>`
    : null);

  return html`<form class="memory-relate" onSubmit=${submit} noValidate aria-label=${t("memory.related.formLabel")}>
    <div class="memory-relate-grid">
      <div class="authored-field">
        <label for="memory-relate-find">${t("memory.related.find")}</label>
        <input id="memory-relate-find" ref=${findRef} type="search" value=${find} autocomplete="off"
          placeholder=${t("memory.related.findPlaceholder")} onInput=${(e) => setFind(e.currentTarget.value)} />
      </div>
      <div class="authored-field">
        <label for="memory-relate-item">${t("memory.related.item")}</label>
        <select id="memory-relate-item" value=${chosen} disabled=${!records}
          aria-invalid=${showProblems && problems.toId ? "true" : undefined}
          aria-describedby=${showProblems && problems.toId ? "memory-relate-item-error" : undefined}
          onChange=${(e) => setToId(e.currentTarget.value)}>
          ${!records ? html`<option value="">${t("memory.related.loadingItems")}</option>` : null}
          ${records && !candidates.length ? html`<option value="">${t("memory.related.noItems")}</option>` : null}
          ${candidates.map((record) => html`<option key=${record.id} value=${record.id}>
            ${t("memory.related.option", { kind: t(`memory.kind.${kindOf(record)}`), title: record.title })}
          </option>`)}
        </select>
        ${fieldError("toId", "memory-relate-item-error")}
      </div>
      <div class="authored-field">
        <label for="memory-relate-predicate">${t("memory.related.predicate")}</label>
        <select id="memory-relate-predicate" value=${choice} onChange=${(e) => setChoice(e.currentTarget.value)}>
          ${COMMON_PREDICATES.map((value) => html`<option key=${value} value=${value}>${t(`memory.predicate.${value}`)}</option>`)}
          <option value=${OTHER}>${t("memory.related.otherPredicate")}</option>
        </select>
      </div>
      ${other ? html`<div class="authored-field">
        <label for="memory-relate-custom">${t("memory.related.customPredicate")}</label>
        <input id="memory-relate-custom" value=${custom} maxLength=${EDGE_LABEL_MAX} autocomplete="off"
          placeholder=${t("memory.related.customPlaceholder")}
          aria-invalid=${showProblems && problems.predicate ? "true" : undefined}
          aria-describedby=${showProblems && problems.predicate ? "memory-relate-custom-error" : undefined}
          onInput=${(e) => setCustom(e.currentTarget.value)} />
        ${fieldError("predicate", "memory-relate-custom-error")}
      </div>` : null}
    </div>
    <details class="memory-more" open=${Boolean(validFrom || validTo)}>
      <summary>${t("memory.related.dates")}</summary>
      <div class="memory-relate-grid">
        <div class="authored-field">
          <label for="memory-relate-from">${t("memory.related.validFrom")}</label>
          <input id="memory-relate-from" type="date" value=${validFrom} onInput=${(e) => setValidFrom(e.currentTarget.value)}
            aria-invalid=${showProblems && problems.validFrom ? "true" : undefined} />
          ${fieldError("validFrom", "memory-relate-from-error")}
        </div>
        <div class="authored-field">
          <label for="memory-relate-to">${t("memory.related.validTo")}</label>
          <input id="memory-relate-to" type="date" value=${validTo} onInput=${(e) => setValidTo(e.currentTarget.value)}
            aria-invalid=${showProblems && problems.validTo ? "true" : undefined} />
          ${fieldError("validTo", "memory-relate-to-error")}
        </div>
      </div>
    </details>
    ${error ? html`<div class="privacy-banner error" role="alert">${linkFailureText(error)}</div>` : null}
    <div class="authored-actions">
      <button type="submit" class="btn-primary" disabled=${saving || !records}>
        ${saving ? t("memory.related.adding") : t("memory.related.save")}
      </button>
      <button type="button" class="btn-secondary" disabled=${saving} onClick=${onCancel}>${t("authored.cancel")}</button>
      <span class="authored-hint">${t("memory.related.privateHint")}</span>
    </div>
  </form>`;
}

function linkFailureText(error) {
  if (error instanceof AuthoredError && error.kind === "conflict") return t("memory.related.addConflict");
  if (error instanceof AuthoredError && error.kind === "notFound") return t("memory.related.addMissing");
  return failureText(error, { action: "save" });
}
