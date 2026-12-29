// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Decisions — records the owner writes and keeps by hand (opt-in: the gateway
 * mounts the authored module only when it boots with OMNESIS_AUTHORED=1, and
 * the shell shows this page only after the module answers).
 *
 * The list shows every record, archived ones on request. A record opens on
 * what it says now; Edit changes its title and text (namespace and slug are
 * fixed when it is created). Each save names the revision it started from, so
 * a save made elsewhere in the meantime is reported as a conflict instead of
 * being overwritten: the draft stays, and the owner compares it with what is
 * there now, saves over it on purpose, or drops the draft. History lists every
 * revision, compares any two line by line, and brings an older one back as a
 * new revision. Archiving hides a record from the active list and restoring
 * brings it back; nothing here deletes a revision.
 *
 * A save that may not have reached the gateway (network failure, gateway
 * error) is resent with the same request id, so trying again cannot apply the
 * same change twice.
 */

import { html } from "htm/preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";

import { ConfirmModal } from "../../components/confirm-modal.js";
import { Loading } from "../../components/loading.js";
import { PageState } from "../../components/page-state.js";
import { TabBar } from "../../components/tab-bar.js";
import { t } from "../../lib/i18n.js";
import { formatDate, formatTime } from "../../lib/locale-format.js";
import { plainNavigation } from "../../lib/navigation.js";
import { replaceRoute, setRouteLeaveGuard } from "../../lib/router.js";
import { useVisiblePoll } from "../../lib/use-visible-poll.js";
import {
  AuthoredError,
  commandAuthored,
  getAuthored,
  historyAuthored,
  listAuthored,
} from "./api.js";
import { renderAuthoredMarkdown } from "./markdown.js";
import {
  MARKDOWN_MAX,
  NAME_MAX,
  REASON_MAX,
  TITLE_MAX,
  collapseUnchanged,
  createRetryIntent,
  diffLines,
  diffSummary,
  draftProblems,
  filterPages,
  isDirty,
  namespacesOf,
  previousRevision,
  revisionAuthorship,
  suggestSlug,
} from "./model.js";
import { useRowWindow } from "./row-window.js";

const LIST_HREF = "/portal/authored";
const NEW_HREF = "/portal/authored/new";
// While an edit is open, how often a visible tab checks whether the record
// moved on elsewhere, so a conflict is visible before Save.
const HEAD_POLL_MS = 20_000;

const recordHref = (id) => `${LIST_HREF}/${encodeURIComponent(id)}`;

/** A sentence for a failed call; the gateway's own words appear only as detail. */
export function failureText(error, { action = "load" } = {}) {
  const kind = error instanceof AuthoredError ? error.kind : "unexpected";
  switch (kind) {
    case "network": return action === "save" ? t("authored.error.networkSave") : t("authored.error.network");
    case "server": return action === "save" ? t("authored.error.serverSave") : t("authored.error.server");
    case "forbidden": return t("authored.error.forbidden");
    case "notFound": return t("authored.error.notFound");
    case "invalid": return error.serverMessage
      ? t("authored.error.invalidDetail", { detail: error.serverMessage })
      : t("authored.error.invalid");
    case "conflict": return t("authored.error.conflict");
    case "unavailable": return t("authored.error.unavailable");
    default: return t("authored.error.unexpected");
  }
}

function isSaveShortcut(event) {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s";
}

export function when(ms) {
  return t("authored.when", { date: formatDate(ms, { year: "numeric", month: "short", day: "numeric" }), time: formatTime(ms) });
}

/** One polite announcement region per page, re-spoken on each new message. */
export function useAnnouncer() {
  const [message, setMessage] = useState({ text: "", id: 0 });
  const announce = useCallback((text) => setMessage((prev) => ({ text, id: prev.id + 1 })), []);
  const region = html`<p class="sr-only" role="status" aria-live="polite" key=${message.id}>${message.text}</p>`;
  return [announce, region];
}

/** Ask before leaving with unsaved work, in the app and on reload. */
export function useLeaveGuard(active, messageKey = "authored.leaveGuard") {
  useEffect(() => {
    if (!active) return undefined;
    setRouteLeaveGuard(() => t(messageKey));
    const warn = (event) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      setRouteLeaveGuard(null);
      window.removeEventListener("beforeunload", warn);
    };
  }, [active, messageKey]);
}

export function AuthoredView({ authoredId = null, authoredNew = false }) {
  if (authoredNew) return html`<${AuthoredCreate} />`;
  if (authoredId) return html`<${AuthoredRecord} key=${authoredId} id=${authoredId} />`;
  return html`<${AuthoredList} />`;
}

// ── list ──────────────────────────────────────────────────────────────

function AuthoredList() {
  const [pages, setPages] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [text, setText] = useState("");
  const [namespace, setNamespace] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const generation = useRef(0);

  const load = useCallback(() => {
    const mine = ++generation.current;
    setLoading(true);
    setError(null);
    listAuthored()
      .then((next) => { if (mine === generation.current) setPages(next); })
      .catch((err) => { if (mine === generation.current) setError(err); })
      .finally(() => { if (mine === generation.current) setLoading(false); });
  }, []);
  useEffect(() => { load(); return () => { generation.current += 1; }; }, [load]);

  const namespaces = useMemo(() => namespacesOf(pages ?? []), [pages]);
  const shown = useMemo(
    () => filterPages(pages ?? [], { text, namespace, showArchived }),
    [pages, text, namespace, showArchived],
  );
  const archivedCount = (pages ?? []).filter((page) => page.archived).length;
  const rows = useRowWindow(shown, `${text}\n${namespace}\n${showArchived}`);
  const newButton = html`<a class="btn-primary authored-new" href=${NEW_HREF} onClick=${plainNavigation(NEW_HREF)}>${t("authored.list.new")}</a>`;

  let body;
  if (loading && !pages) body = html`<${Loading} label=${t("authored.list.loading")} />`;
  else if (error && !pages) {
    body = html`<${PageState} title=${t("authored.list.failedTitle")} message=${failureText(error)} error=${error} onRetry=${load} />`;
  } else if (!pages.length) {
    body = html`<${PageState} title=${t("authored.list.emptyTitle")} message=${t("authored.list.emptyBody")} action=${newButton} />`;
  } else {
    body = html`
      <div class="authored-filters" role="search" aria-label=${t("authored.list.filtersLabel")}>
        <label class="authored-field authored-filter-text">
          <span>${t("authored.list.filter")}</span>
          <input type="search" value=${text} onInput=${(e) => setText(e.currentTarget.value)}
            placeholder=${t("authored.list.filterPlaceholder")} />
        </label>
        <label class="authored-field">
          <span>${t("authored.field.namespace")}</span>
          <select value=${namespace} onChange=${(e) => setNamespace(e.currentTarget.value)}>
            <option value="">${t("authored.list.allNamespaces")}</option>
            ${namespaces.map((ns) => html`<option key=${ns} value=${ns}>${ns}</option>`)}
          </select>
        </label>
        <label class="authored-check">
          <input type="checkbox" checked=${showArchived} onChange=${(e) => setShowArchived(e.currentTarget.checked)} />
          <span>${t("authored.list.showArchived", { count: archivedCount })}</span>
        </label>
      </div>
      <p class="sr-only" role="status" aria-live="polite">${t("authored.list.shownCount", { count: shown.length })}</p>
      ${shown.length
        ? html`<ul class="authored-list" aria-label=${t("authored.list.label")}>
            ${rows.visible.map((page) => html`<${AuthoredRow} key=${page.id} page=${page} />`)}
          </ul>
          ${rows.more}`
        : html`<${PageState} title=${t("authored.list.noMatchesTitle")} message=${t("authored.list.noMatchesBody")} />`}
    `;
  }

  return html`<div class="authored-view">
    <header class="authored-header">
      <div>
        <h1>${t("authored.title")}</h1>
        <p class="authored-lede">${t("authored.lede")}</p>
      </div>
      ${pages && pages.length ? newButton : null}
    </header>
    ${error && pages ? html`<div class="privacy-banner error" role="alert">${failureText(error)}</div>` : null}
    ${body}
  </div>`;
}

function AuthoredRow({ page }) {
  const href = recordHref(page.id);
  return html`<li class=${`authored-row${page.archived ? " archived" : ""}`}>
    <a href=${href} onClick=${plainNavigation(href)}>
      <span class="authored-row-title">${page.title}</span>
      <span class="authored-row-meta">
        <code>${page.namespace}/${page.slug}</code>
        <span>${t("authored.revisionShort", { revision: page.revision })}</span>
        <span>${t("authored.updated", { when: when(page.updatedAt) })}</span>
        ${page.archived ? html`<span class="authored-badge">${t("authored.archivedBadge")}</span>` : null}
      </span>
    </a>
  </li>`;
}

// ── shared editing pieces ─────────────────────────────────────────────

function FieldError({ id, problem }) {
  if (!problem) return null;
  return html`<span class="authored-field-error" id=${id}>${t(problem, { max: problem.endsWith("nameTooLong") ? NAME_MAX : problem.endsWith("titleTooLong") ? TITLE_MAX : MARKDOWN_MAX })}</span>`;
}

function MarkdownField({ id, value, onInput, problem, label = t("authored.field.markdown"), rows = 16 }) {
  const [preview, setPreview] = useState(false);
  const errorId = `${id}-error`;
  return html`<div class="authored-field authored-markdown">
    <div class="authored-markdown-head">
      <label for=${id}>${label}</label>
      <div class="segmented" role="group" aria-label=${t("authored.markdown.modeLabel")}>
        <button type="button" class=${preview ? "" : "active"} aria-pressed=${!preview} onClick=${() => setPreview(false)}>${t("authored.markdown.write")}</button>
        <button type="button" class=${preview ? "active" : ""} aria-pressed=${preview} onClick=${() => setPreview(true)}>${t("authored.markdown.preview")}</button>
      </div>
    </div>
    ${preview
      ? html`<div class="authored-preview doc-content" tabindex="0" aria-label=${t("authored.markdown.previewLabel")}
          dangerouslySetInnerHTML=${{ __html: value.trim() ? renderAuthoredMarkdown(value) : "" }}></div>
          ${value.trim() ? null : html`<p class="authored-hint">${t("authored.markdown.previewEmpty")}</p>`}`
      : html`<textarea id=${id} value=${value} rows=${rows} spellcheck="true"
          aria-invalid=${problem ? "true" : undefined} aria-describedby=${`${id}-hint${problem ? ` ${errorId}` : ""}`}
          onInput=${(e) => onInput(e.currentTarget.value)}></textarea>`}
    <span class="authored-hint" id=${`${id}-hint`}>${t("authored.markdown.hint", { count: [...value].length, max: MARKDOWN_MAX })}</span>
    <${FieldError} id=${errorId} problem=${problem} />
  </div>`;
}

function TextField({ id, label, value, onInput, problem, hint, readOnly = false, maxLength, inputRef, autocomplete = "off", list }) {
  const errorId = `${id}-error`;
  const hintId = hint ? `${id}-hint` : null;
  const describedBy = [hintId, problem ? errorId : null].filter(Boolean).join(" ") || undefined;
  return html`<div class="authored-field">
    <label for=${id}>${label}</label>
    <input id=${id} ref=${inputRef} value=${value} readOnly=${readOnly} maxLength=${maxLength} autocomplete=${autocomplete}
      list=${list} spellcheck=${readOnly ? "false" : undefined}
      aria-invalid=${problem ? "true" : undefined} aria-describedby=${describedBy}
      onInput=${onInput ? (e) => onInput(e.currentTarget.value) : undefined} />
    ${hint ? html`<span class="authored-hint" id=${hintId}>${hint}</span>` : null}
    <${FieldError} id=${errorId} problem=${problem} />
  </div>`;
}

/** Focus the first field with a problem, so the owner lands where to fix it. */
function focusFirstProblem(form, problems) {
  const first = ["title", "namespace", "slug", "markdown"].find((key) => problems[key]);
  if (!first || !form) return;
  form.querySelector(`[data-field="${first}"] input, [data-field="${first}"] textarea`)?.focus();
}

// ── create ────────────────────────────────────────────────────────────

function AuthoredCreate() {
  const [draft, setDraft] = useState({ namespace: "", slug: "", title: "", markdown: "", reason: "" });
  const [slugTouched, setSlugTouched] = useState(false);
  const [showProblems, setShowProblems] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [namespaces, setNamespaces] = useState([]);
  const retry = useRef(createRetryIntent());
  const formRef = useRef(null);
  const titleRef = useRef(null);
  const [announce, region] = useAnnouncer();

  useEffect(() => {
    titleRef.current?.focus();
    let live = true;
    listAuthored().then((pages) => { if (live) setNamespaces(namespacesOf(pages)); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const started = Boolean(draft.title || draft.markdown || draft.namespace || draft.slug || draft.reason);
  useLeaveGuard(started && !saving);
  const problems = draftProblems(draft, { create: true });
  const visible = showProblems ? problems : {};

  const update = (key) => (value) => setDraft((prev) => {
    const next = { ...prev, [key]: value };
    if (key === "title" && !slugTouched) next.slug = suggestSlug(value);
    return next;
  });

  const submit = async (event) => {
    event?.preventDefault();
    if (saving) return;
    if (Object.keys(problems).length) {
      setShowProblems(true);
      announce(t("authored.validation.fixFields"));
      focusFirstProblem(formRef.current, problems);
      return;
    }
    setSaving(true);
    setError(null);
    const command = retry.current.prepare({
      op: "create",
      namespace: draft.namespace,
      slug: draft.slug,
      title: draft.title,
      markdown: draft.markdown,
      ...(draft.reason.trim() ? { reason: draft.reason.trim() } : {}),
    });
    try {
      const { page } = await commandAuthored(command);
      retry.current.settle(false);
      setRouteLeaveGuard(null);
      replaceRoute(recordHref(page.id));
    } catch (err) {
      retry.current.settle(err instanceof AuthoredError && err.retryable);
      setError(err);
      setSaving(false);
      announce(createFailureText(err));
    }
  };

  return html`<div class="authored-view">
    ${region}
    <header class="authored-header">
      <div>
        <a class="btn-back" href=${LIST_HREF} onClick=${plainNavigation(LIST_HREF)}>${t("authored.back")}</a>
        <h1>${t("authored.create.title")}</h1>
        <p class="authored-lede">${t("authored.create.lede")}</p>
      </div>
    </header>
    ${error ? html`<div class="privacy-banner error" role="alert">${createFailureText(error)}</div>` : null}
    <form class="authored-form" ref=${formRef} onSubmit=${submit} noValidate
      onKeyDown=${(e) => { if (isSaveShortcut(e)) { e.preventDefault(); submit(); } }}>
      <div data-field="title">
        <${TextField} id="authored-title" label=${t("authored.field.title")} value=${draft.title} onInput=${update("title")}
          problem=${visible.title} inputRef=${titleRef} />
      </div>
      <div class="authored-name-row">
        <div data-field="namespace">
          <${TextField} id="authored-namespace" label=${t("authored.field.namespace")} value=${draft.namespace}
            onInput=${(v) => update("namespace")(v.toLowerCase())} problem=${visible.namespace}
            hint=${t("authored.field.nameHint")} list="authored-namespaces" />
          <datalist id="authored-namespaces">${namespaces.map((ns) => html`<option key=${ns} value=${ns} />`)}</datalist>
        </div>
        <div data-field="slug">
          <${TextField} id="authored-slug" label=${t("authored.field.slug")} value=${draft.slug}
            onInput=${(v) => { setSlugTouched(true); update("slug")(v.toLowerCase()); }} problem=${visible.slug}
            hint=${t("authored.field.slugHint")} />
        </div>
      </div>
      <div data-field="markdown">
        <${MarkdownField} id="authored-markdown" value=${draft.markdown} onInput=${update("markdown")} problem=${visible.markdown} />
      </div>
      <${TextField} id="authored-reason" label=${t("authored.field.reason")} value=${draft.reason} onInput=${update("reason")}
        maxLength=${REASON_MAX} hint=${t("authored.field.reasonHint")} />
      <div class="authored-actions">
        <button type="submit" class="btn-primary" disabled=${saving} aria-keyshortcuts="Control+S Meta+S">
          ${saving ? t("authored.create.saving") : t("authored.create.save")}
        </button>
        <a class="btn-secondary" href=${LIST_HREF} onClick=${plainNavigation(LIST_HREF)}>${t("authored.cancel")}</a>
        <span class="authored-hint">${t("authored.shortcutHint")}</span>
      </div>
    </form>
  </div>`;
}

function createFailureText(error) {
  // A conflict on create means the slug is taken in that namespace.
  if (error instanceof AuthoredError && error.kind === "conflict") return t("authored.create.slugTaken");
  return failureText(error, { action: "save" });
}

// ── one record ────────────────────────────────────────────────────────

function AuthoredRecord({ id }) {
  const [page, setPage] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [tab, setTab] = useState("record");
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [historyKey, setHistoryKey] = useState(0);
  const generation = useRef(0);
  const statusRetry = useRef(createRetryIntent());
  const [announce, region] = useAnnouncer();
  const headingRef = useRef(null);

  const load = useCallback(() => {
    const mine = ++generation.current;
    setLoadError(null);
    return getAuthored(id)
      .then((next) => { if (mine === generation.current) setPage(next); return next; })
      .catch((err) => { if (mine === generation.current) setLoadError(err); return null; });
  }, [id]);
  useEffect(() => { load(); return () => { generation.current += 1; }; }, [load]);

  const applySaved = (next, message) => {
    generation.current += 1;
    setPage(next);
    setHistoryKey((key) => key + 1);
    setNotice({ tone: "success", text: message });
    announce(message);
  };

  const changeArchived = async (archive) => {
    if (busy || !page) return;
    setBusy(true);
    setNotice(null);
    const command = statusRetry.current.prepare({ op: archive ? "archive" : "restore", id: page.id, expectedRevision: page.revision });
    try {
      const { page: next } = await commandAuthored(command);
      statusRetry.current.settle(false);
      applySaved(next, archive ? t("authored.record.archived", { revision: next.revision }) : t("authored.record.restored", { revision: next.revision }));
    } catch (err) {
      statusRetry.current.settle(err instanceof AuthoredError && err.retryable);
      if (err instanceof AuthoredError && err.kind === "conflict") {
        await load();
        setHistoryKey((key) => key + 1);
        setNotice({ tone: "warning", text: t("authored.record.statusConflict") });
        announce(t("authored.record.statusConflict"));
      } else {
        setNotice({ tone: "error", text: failureText(err, { action: "save" }) });
        announce(failureText(err, { action: "save" }));
      }
    } finally {
      setBusy(false);
      setConfirmArchive(false);
    }
  };

  if (!page) {
    return html`<div class="authored-view">
      <a class="btn-back" href=${LIST_HREF} onClick=${plainNavigation(LIST_HREF)}>${t("authored.back")}</a>
      ${loadError
        ? html`<${PageState}
            title=${loadError instanceof AuthoredError && loadError.kind === "notFound" ? t("authored.record.missingTitle") : t("authored.record.failedTitle")}
            message=${failureText(loadError)}
            error=${loadError instanceof AuthoredError && loadError.kind === "notFound" ? null : loadError}
            onRetry=${loadError instanceof AuthoredError && loadError.kind === "notFound" ? null : load} />`
        : html`<${Loading} label=${t("authored.record.loading")} />`}
    </div>`;
  }

  const tabs = [
    { key: "record", label: t("authored.tab.record") },
    { key: "history", label: t("authored.tab.history") },
  ];

  return html`<div class="authored-view">
    ${region}
    <header class="authored-header">
      <div>
        <a class="btn-back" href=${LIST_HREF} onClick=${plainNavigation(LIST_HREF)}>${t("authored.back")}</a>
        <h1 ref=${headingRef} tabindex="-1">${page.title}</h1>
        <p class="authored-row-meta">
          <code>${page.namespace}/${page.slug}</code>
          <span>${t("authored.revisionShort", { revision: page.revision })}</span>
          <span>${t("authored.updated", { when: when(page.updatedAt) })}</span>
          <span>${t("authored.created", { when: when(page.createdAt) })}</span>
          ${page.archived ? html`<span class="authored-badge">${t("authored.archivedBadge")}</span>` : null}
        </p>
      </div>
      ${editing ? null : html`<div class="authored-header-actions">
        ${page.archived
          ? html`<button type="button" class="btn-secondary" disabled=${busy} onClick=${() => changeArchived(false)}>${t("authored.record.restore")}</button>`
          : html`
            <button type="button" class="btn-primary" disabled=${busy} onClick=${() => { setTab("record"); setNotice(null); setEditing(true); }}>${t("authored.record.edit")}</button>
            <button type="button" class="btn-secondary" disabled=${busy} onClick=${() => setConfirmArchive(true)}>${t("authored.record.archive")}</button>`}
      </div>`}
    </header>
    ${notice ? html`<div class=${`privacy-banner ${notice.tone}`} role=${notice.tone === "error" ? "alert" : undefined}>${notice.text}</div>` : null}
    ${page.archived && !editing ? html`<div class="privacy-banner warning">${t("authored.record.archivedNote")}</div>` : null}
    ${editing
      ? html`<${AuthoredEditor}
          page=${page}
          announce=${announce}
          onSaved=${(next, { keepEditing, message }) => {
            applySaved(next, message);
            if (!keepEditing) {
              setEditing(false);
              headingRef.current?.focus();
            }
          }}
          onHeadChanged=${(next) => { setPage(next); setHistoryKey((key) => key + 1); }}
          onClose=${() => { setEditing(false); headingRef.current?.focus(); }} />`
      : html`
        <${TabBar} tabs=${tabs} active=${tab} onSelect=${setTab} label=${t("authored.tab.label")} />
        ${tab === "record"
          ? html`<article class="authored-body doc-content" aria-label=${t("authored.record.bodyLabel")}
              dangerouslySetInnerHTML=${{ __html: renderAuthoredMarkdown(page.markdown) }}></article>`
          : html`<${AuthoredHistory} key=${historyKey} page=${page} announce=${announce}
              onReverted=${(next) => { applySaved(next, t("authored.history.reverted", { revision: next.revision })); setTab("record"); }}
              onStale=${() => { load(); setHistoryKey((key) => key + 1); }} />`}`}
    <${ConfirmModal}
      open=${confirmArchive}
      title=${t("authored.archive.title")}
      body=${t("authored.archive.body", { title: page.title })}
      confirmLabel=${busy ? t("authored.archive.working") : t("authored.archive.confirm")}
      cancelLabel=${t("authored.cancel")}
      confirmDisabled=${busy}
      cancelDisabled=${busy}
      onConfirm=${() => changeArchived(true)}
      onCancel=${() => setConfirmArchive(false)} />
  </div>`;
}

// ── edit ──────────────────────────────────────────────────────────────

/**
 * The edit form. `base` is the revision the draft started from; a save names
 * it, and a conflict replaces nothing the owner typed.
 */
// Message keys the editor uses that name the record; a page that shows
// another kind of record passes its own.
const EDITOR_WORDING = {
  heading: "authored.edit.heading",
  discardConfirm: "authored.edit.discardConfirm",
  leaveGuard: "authored.leaveGuard",
};

/**
 * `showNames: false` leaves out the fixed namespace and slug, for pages that
 * keep those names to themselves.
 */
export function AuthoredEditor({ page, announce, onSaved, onHeadChanged, onClose, showNames = true, wording = EDITOR_WORDING }) {
  const words = { ...EDITOR_WORDING, ...wording };
  const [base, setBase] = useState(page);
  const [draft, setDraft] = useState({ title: page.title, markdown: page.markdown, reason: "" });
  const [showProblems, setShowProblems] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  // The newer revision found while editing: `{ page, fromSave }`.
  const [conflict, setConflict] = useState(null);
  const [comparing, setComparing] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const retry = useRef(createRetryIntent());
  const formRef = useRef(null);
  const titleRef = useRef(null);
  const savingRef = useRef(false);

  useEffect(() => { titleRef.current?.focus(); }, []);

  const dirty = isDirty(draft, base) || Boolean(draft.reason.trim());
  useLeaveGuard(dirty && !saving, words.leaveGuard);
  const problems = draftProblems(draft);
  const visible = showProblems ? problems : {};

  // Notice a save made elsewhere before this one is sent.
  useVisiblePoll(() => {
    if (savingRef.current || conflict) return;
    getAuthored(base.id).then((head) => {
      if (savingRef.current || head.revision <= base.revision) return;
      setConflict((current) => current ?? { page: head, fromSave: false });
      onHeadChanged(head);
      announce(t("authored.conflict.early", { revision: head.revision }));
    }).catch(() => {});
  }, HEAD_POLL_MS, { enabled: !conflict });

  const save = async ({ over = null } = {}) => {
    if (savingRef.current) return;
    if (Object.keys(problems).length) {
      setShowProblems(true);
      announce(t("authored.validation.fixFields"));
      focusFirstProblem(formRef.current, problems);
      return;
    }
    const expected = over ?? base;
    if (!isDirty(draft, expected)) {
      // Saving over a revision that already says the same thing.
      if (over) { setBase(over); setConflict(null); setComparing(false); }
      onClose();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    const sent = { title: draft.title, markdown: draft.markdown };
    const command = retry.current.prepare({
      op: "patch",
      id: base.id,
      expectedRevision: expected.revision,
      ...(sent.title !== expected.title ? { title: sent.title } : {}),
      ...(sent.markdown !== expected.markdown ? { markdown: sent.markdown } : {}),
      ...(draft.reason.trim() ? { reason: draft.reason.trim() } : {}),
    });
    try {
      const { page: next, replayed } = await commandAuthored(command);
      retry.current.settle(false);
      setConflict(null);
      setComparing(false);
      // Typing continued while the save was in flight: keep the newer draft.
      const current = draftRef.current;
      const kept = current.title !== sent.title || current.markdown !== sent.markdown;
      setBase(next);
      const message = kept
        ? t("authored.edit.savedKept", { revision: next.revision })
        : replayed ? t("authored.edit.savedReplayed", { revision: next.revision }) : t("authored.edit.saved", { revision: next.revision });
      if (kept) setDraft((prev) => ({ ...prev, reason: "" }));
      else setRouteLeaveGuard(null);
      onSaved(next, { keepEditing: kept, message });
    } catch (err) {
      retry.current.settle(err instanceof AuthoredError && err.retryable);
      if (err instanceof AuthoredError && err.kind === "conflict") {
        try {
          const head = await getAuthored(base.id);
          setConflict({ page: head, fromSave: true });
          onHeadChanged(head);
          announce(t("authored.conflict.title", { revision: head.revision }));
        } catch (readErr) {
          setError(readErr);
          announce(failureText(readErr));
        }
      } else {
        setError(err);
        announce(failureText(err, { action: "save" }));
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const discard = () => {
    if (conflict) onHeadChanged(conflict.page);
    setRouteLeaveGuard(null);
    onClose();
  };

  const cancel = () => {
    if (dirty && !window.confirm(t(words.discardConfirm))) return;
    setRouteLeaveGuard(null);
    onClose();
  };

  return html`<form class="authored-form" ref=${formRef} noValidate
    onSubmit=${(e) => { e.preventDefault(); if (!conflict) save(); }}
    onKeyDown=${(e) => {
      if (isSaveShortcut(e)) { e.preventDefault(); if (!conflict) save(); }
      else if (e.key === "Escape" && !e.defaultPrevented && !saving) { e.preventDefault(); cancel(); }
    }}>
    <h2 class="sr-only">${t(words.heading)}</h2>
    ${conflict ? html`<${ConflictPanel}
      conflict=${conflict} base=${base} draft=${draft} saving=${saving} comparing=${comparing}
      onCompare=${() => setComparing((value) => !value)}
      onSaveOver=${() => save({ over: conflict.page })}
      onDiscard=${discard} />` : null}
    ${error ? html`<div class="privacy-banner error" role="alert">${failureText(error, { action: "save" })}</div>` : null}
    <p class="authored-hint">${t("authored.edit.basedOn", { revision: base.revision })}</p>
    ${showNames ? html`<div class="authored-name-row">
      <${TextField} id="authored-edit-namespace" label=${t("authored.field.namespace")} value=${page.namespace} readOnly hint=${t("authored.field.fixedHint")} />
      <${TextField} id="authored-edit-slug" label=${t("authored.field.slug")} value=${page.slug} readOnly hint=${t("authored.field.fixedHint")} />
    </div>` : null}
    <div data-field="title">
      <${TextField} id="authored-edit-title" label=${t("authored.field.title")} value=${draft.title}
        onInput=${(v) => setDraft((prev) => ({ ...prev, title: v }))} problem=${visible.title} inputRef=${titleRef} />
    </div>
    <div data-field="markdown">
      <${MarkdownField} id="authored-edit-markdown" value=${draft.markdown}
        onInput=${(v) => setDraft((prev) => ({ ...prev, markdown: v }))} problem=${visible.markdown} />
    </div>
    <${TextField} id="authored-edit-reason" label=${t("authored.field.reason")} value=${draft.reason}
      onInput=${(v) => setDraft((prev) => ({ ...prev, reason: v }))} maxLength=${REASON_MAX} hint=${t("authored.field.reasonHint")} />
    <div class="authored-actions">
      <button type="submit" class="btn-primary" disabled=${saving || Boolean(conflict)} aria-keyshortcuts="Control+S Meta+S">
        ${saving ? t("authored.edit.saving") : t("authored.edit.save")}
      </button>
      <button type="button" class="btn-secondary" disabled=${saving} onClick=${cancel} aria-keyshortcuts="Escape">${t("authored.cancel")}</button>
      <span class="authored-hint">${t("authored.edit.shortcutHint")}</span>
    </div>
  </form>`;
}

function ConflictPanel({ conflict, base, draft, saving, comparing, onCompare, onSaveOver, onDiscard }) {
  const head = conflict.page;
  const panelRef = useRef(null);
  useEffect(() => { if (conflict.fromSave) panelRef.current?.focus(); }, [conflict]);
  return html`<section class="authored-conflict" role="alert" tabindex="-1" ref=${panelRef} aria-labelledby="authored-conflict-title">
    <h2 id="authored-conflict-title">${t("authored.conflict.title", { revision: head.revision })}</h2>
    <p>${t("authored.conflict.body", { base: base.revision, revision: head.revision, when: when(head.updatedAt) })}</p>
    ${head.archived ? html`<p>${t("authored.conflict.archived")}</p>` : null}
    <div class="authored-actions">
      <button type="button" class="btn-secondary" aria-expanded=${comparing} aria-controls="authored-conflict-compare" onClick=${onCompare}>
        ${comparing ? t("authored.conflict.hideCompare") : t("authored.conflict.compare")}
      </button>
      <button type="button" class="btn-primary" disabled=${saving || head.archived} onClick=${onSaveOver}>
        ${saving ? t("authored.edit.saving") : t("authored.conflict.saveOver", { revision: head.revision })}
      </button>
      <button type="button" class="btn-secondary" disabled=${saving} onClick=${onDiscard}>${t("authored.conflict.discard")}</button>
    </div>
    ${comparing ? html`<div id="authored-conflict-compare">
      <${Comparison}
        beforeLabel=${t("authored.conflict.theirs", { revision: head.revision })}
        afterLabel=${t("authored.conflict.yours")}
        before=${head} after=${{ ...head, title: draft.title, markdown: draft.markdown }} />
    </div>` : null}
  </section>`;
}

// ── comparison ────────────────────────────────────────────────────────

/**
 * Two versions line by line. Each changed line carries a word and a sign, not
 * only a color, and unchanged runs collapse until asked for.
 */
function Comparison({ before, after, beforeLabel, afterLabel }) {
  const [full, setFull] = useState(false);
  const rows = useMemo(() => diffLines(before.markdown, after.markdown), [before.markdown, after.markdown]);
  const { added, removed } = diffSummary(rows);
  const shown = full ? rows : collapseUnchanged(rows);
  const titleChanged = before.title !== after.title;
  const archiveChanged = before.archived !== after.archived;
  return html`<div class="authored-compare">
    <p class="authored-compare-sides">
      <span><span class="authored-sign removed" aria-hidden="true">−</span> ${beforeLabel}</span>
      <span><span class="authored-sign added" aria-hidden="true">+</span> ${afterLabel}</span>
    </p>
    ${titleChanged ? html`<dl class="authored-title-change">
      <dt>${t("authored.compare.titleBefore")}</dt><dd>${before.title}</dd>
      <dt>${t("authored.compare.titleAfter")}</dt><dd>${after.title}</dd>
    </dl>` : null}
    ${archiveChanged ? html`<p class="authored-hint">${after.archived ? t("authored.compare.becameArchived") : t("authored.compare.becameActive")}</p>` : null}
    <p class="authored-compare-summary">
      ${added || removed ? t("authored.compare.summary", { added, removed }) : t("authored.compare.noTextChanges")}
      ${rows.some((row) => row.kind === "same") && (added || removed)
        ? html` <button type="button" class="btn-tiny" aria-pressed=${full} onClick=${() => setFull((v) => !v)}>
            ${full ? t("authored.compare.changedOnly") : t("authored.compare.allLines")}
          </button>`
        : null}
    </p>
    ${added || removed ? html`<ol class="authored-diff" aria-label=${t("authored.compare.label")}>
      ${shown.map((row, index) => row.kind === "gap"
        ? html`<li key=${`gap-${index}`} class="authored-diff-gap">${t("authored.compare.gap", { count: row.count })}</li>`
        : html`<li key=${index} class=${`authored-diff-line ${row.kind}`}>
            <span class="authored-diff-num" aria-hidden="true">${row.oldLine ?? ""}</span>
            <span class="authored-diff-num" aria-hidden="true">${row.newLine ?? ""}</span>
            <span class="authored-sign" aria-hidden="true">${row.kind === "added" ? "+" : row.kind === "removed" ? "−" : " "}</span>
            <span class="sr-only">${row.kind === "added" ? t("authored.compare.addedLine") : row.kind === "removed" ? t("authored.compare.removedLine") : ""}</span>
            <span class="authored-diff-text">${row.text || " "}</span>
          </li>`)}
    </ol>` : null}
  </div>`;
}

// ── history ───────────────────────────────────────────────────────────

/**
 * Who saved a revision and why, as the owner's history reports it. Both are
 * the gateway's text, rendered as text; nothing shows when neither is there.
 */
export function RevisionAuthorship({ revision }) {
  const authorship = revisionAuthorship(revision);
  if (!authorship) return null;
  return html`<dl class="authored-revision-meta">
    ${authorship.actorId ? html`<div>
      <dt>${t("authored.history.savedBy")}</dt>
      <dd class="authored-revision-actor">${authorship.actorId}</dd>
    </div>` : null}
    ${authorship.reason ? html`<div>
      <dt>${t("authored.history.reason")}</dt>
      <dd class="authored-revision-reason">${authorship.reason}</dd>
    </div>` : null}
  </dl>`;
}

// Message keys the history uses that name the record; a page that shows
// another kind of record passes its own.
const HISTORY_WORDING = {
  emptyBody: "authored.history.emptyBody",
  revertBody: "authored.history.revertBody",
  revertConflict: "authored.history.revertConflict",
};

export function AuthoredHistory({ page, announce, onReverted, onStale, wording = HISTORY_WORDING }) {
  const words = { ...HISTORY_WORDING, ...wording };
  const [history, setHistory] = useState(null);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(page.revision);
  const [against, setAgainst] = useState(null);
  const [showRendered, setShowRendered] = useState(false);
  const [reverting, setReverting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [revertError, setRevertError] = useState(null);
  const retry = useRef(createRetryIntent());
  const listRef = useRef(null);

  const load = useCallback(() => {
    let live = true;
    setError(null);
    historyAuthored(page.id)
      .then((pages) => {
        if (!live) return;
        const sorted = [...pages].sort((a, b) => b.revision - a.revision);
        setHistory(sorted);
        const head = sorted[0]?.revision ?? page.revision;
        setSelected(head);
        setAgainst(previousRevision(sorted, head));
      })
      .catch((err) => { if (live) setError(err); });
    return () => { live = false; };
  }, [page.id, page.revision]);
  useEffect(() => load(), [load]);

  if (error) return html`<${PageState} title=${t("authored.history.failedTitle")} message=${failureText(error)} error=${error} onRetry=${load} />`;
  if (!history) return html`<${Loading} label=${t("authored.history.loading")} />`;
  if (!history.length) return html`<${PageState} title=${t("authored.history.emptyTitle")} message=${t(words.emptyBody)} />`;

  const head = history[0];
  const chosen = history.find((rev) => rev.revision === selected) ?? head;
  const other = against == null ? null : history.find((rev) => rev.revision === against) ?? null;

  const select = (revision) => {
    setSelected(revision);
    setAgainst(previousRevision(history, revision));
    setRevertError(null);
  };

  // Arrow keys move through the revisions; Home and End jump to the ends.
  const onListKey = (event) => {
    const index = history.findIndex((rev) => rev.revision === chosen.revision);
    let next = null;
    if (event.key === "ArrowDown") next = Math.min(history.length - 1, index + 1);
    else if (event.key === "ArrowUp") next = Math.max(0, index - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = history.length - 1;
    if (next == null) return;
    event.preventDefault();
    select(history[next].revision);
    listRef.current?.querySelectorAll("button")[next]?.focus();
  };

  const revert = async () => {
    if (busy) return;
    setBusy(true);
    setRevertError(null);
    const command = retry.current.prepare({
      op: "revert",
      id: page.id,
      targetRevision: chosen.revision,
      expectedRevision: head.revision,
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    });
    try {
      const { page: next } = await commandAuthored(command);
      retry.current.settle(false);
      setReverting(false);
      onReverted(next);
    } catch (err) {
      retry.current.settle(err instanceof AuthoredError && err.retryable);
      if (err instanceof AuthoredError && err.kind === "conflict") {
        setReverting(false);
        announce(t(words.revertConflict));
        onStale();
      } else {
        setRevertError(err);
        announce(failureText(err, { action: "save" }));
      }
    } finally {
      setBusy(false);
    }
  };

  return html`<div class="authored-history">
    <ol class="authored-revisions" ref=${listRef} aria-label=${t("authored.history.label")} onKeyDown=${onListKey}>
      ${history.map((rev) => {
        const isSelected = rev.revision === chosen.revision;
        return html`<li key=${rev.revision}>
          <button type="button" class=${`authored-revision${isSelected ? " selected" : ""}`} aria-pressed=${isSelected}
            tabindex=${isSelected ? 0 : -1} onClick=${() => select(rev.revision)}>
            <span class="authored-revision-number">${t("authored.revisionShort", { revision: rev.revision })}
              ${rev.revision === head.revision ? html` <span class="authored-badge current">${t("authored.history.current")}</span>` : null}
              ${rev.archived ? html` <span class="authored-badge">${t("authored.archivedBadge")}</span>` : null}</span>
            <span class="authored-revision-title">${rev.title}</span>
            <span class="authored-revision-when">${when(rev.updatedAt)}</span>
          </button>
        </li>`;
      })}
    </ol>
    <section class="authored-revision-detail" aria-labelledby="authored-revision-heading">
      <h2 id="authored-revision-heading">${t("authored.history.revisionHeading", { revision: chosen.revision })}</h2>
      <${RevisionAuthorship} revision=${chosen} />
      <div class="authored-compare-controls">
        <label class="authored-field">
          <span>${t("authored.history.compareWith")}</span>
          <select value=${against == null ? "" : String(against)} onChange=${(e) => setAgainst(e.currentTarget.value === "" ? null : Number(e.currentTarget.value))}>
            <option value="">${t("authored.history.compareNone")}</option>
            ${history.filter((rev) => rev.revision !== chosen.revision).map((rev) =>
              html`<option key=${rev.revision} value=${String(rev.revision)}>${t("authored.revisionShort", { revision: rev.revision })}</option>`)}
          </select>
        </label>
        <button type="button" class="btn-tiny" aria-pressed=${showRendered} onClick=${() => setShowRendered((v) => !v)}>
          ${showRendered ? t("authored.history.hideRendered") : t("authored.history.showRendered")}
        </button>
        ${chosen.revision !== head.revision
          ? html`<button type="button" class="btn-secondary" onClick=${() => { setReason(""); setRevertError(null); setReverting(true); }}>
              ${t("authored.history.revert")}
            </button>`
          : null}
      </div>
      ${other
        ? html`<${Comparison}
            before=${other.revision < chosen.revision ? other : chosen}
            after=${other.revision < chosen.revision ? chosen : other}
            beforeLabel=${t("authored.revisionShort", { revision: Math.min(other.revision, chosen.revision) })}
            afterLabel=${t("authored.revisionShort", { revision: Math.max(other.revision, chosen.revision) })} />`
        : html`<p class="authored-hint">${t("authored.history.firstRevision")}</p>`}
      ${showRendered ? html`<article class="authored-body doc-content" aria-label=${t("authored.history.renderedLabel", { revision: chosen.revision })}
          dangerouslySetInnerHTML=${{ __html: renderAuthoredMarkdown(chosen.markdown) }}></article>` : null}
    </section>
    <${ConfirmModal}
      open=${reverting}
      title=${t("authored.history.revertTitle", { revision: chosen.revision })}
      body=${html`<p>${t(words.revertBody, { revision: chosen.revision, next: head.revision + 1 })}</p>
        <div class="authored-field">
          <label for="authored-revert-reason">${t("authored.field.reason")}</label>
          <input id="authored-revert-reason" value=${reason} maxLength=${REASON_MAX} onInput=${(e) => setReason(e.currentTarget.value)} />
        </div>
        ${revertError ? html`<p class="authored-field-error" role="alert">${failureText(revertError, { action: "save" })}</p>` : null}`}
      confirmLabel=${busy ? t("authored.history.reverting") : t("authored.history.revertConfirm")}
      cancelLabel=${t("authored.cancel")}
      confirmDisabled=${busy}
      cancelDisabled=${busy}
      onConfirm=${revert}
      onCancel=${() => setReverting(false)} />
  </div>`;
}

