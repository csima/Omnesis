// Portable manifest -> Omnesis authored-page importer core.
// Pure ESM, no import of the Omnesis source and no filesystem or network access beyond reading
// the two manifest files: everything it needs from the gateway arrives through `deps`
// ({ applyAuthoredCommand, readAuthored, validateCommand, kinds }). The caller supplies those
// and an open, offline, isolated database handle; this module never opens or selects a database.
//
// Contract: records.ndjson + edges.ndjson (normalized manifest) -> authored pages/revisions/edges
// written ONLY through deps.applyAuthoredCommand, as one atomic outer transaction.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const IMPORT_ACTOR = Object.freeze({
  id: "owner:cbrain-import",
  owner: true,
  namespaces: [],
  write: true,
});
export const IMPORT_SALT = "cbrain-import/v1";
export const IMPORT_REASON = "cbrain import";
const AUTHORED_TABLES = [
  "authored_pages",
  "authored_revisions",
  "authored_receipts",
  "authored_events",
  "authored_edges",
];
const REQUIRED_COLUMNS = {
  authored_pages: ["kind", "visibility", "occurred_on", "metadata"],
  authored_edges: ["retired_at", "retired_actor_id", "visibility", "provenance"],
};

export class ImportError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}
const fail = (code, msg) => {
  throw new ImportError(code, msg);
};
class DryRunRollback extends Error {
  constructor(result) {
    super("dry run");
    this.result = result;
  }
}

// ---------- helpers ----------
export const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Deterministic UUID (v5 layout) for one step; same manifest step -> same request id forever. */
export function requestIdFor(importId, ...parts) {
  return requestIdWithSalt(IMPORT_SALT, importId, ...parts);
}
function requestIdWithSalt(salt, importId, ...parts) {
  const h = createHash("sha256")
    .update([salt, importId, ...parts].join("\0"))
    .digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}
export const canon = stableStringify;

// ---------- manifest ----------
export function loadNdjson(path) {
  const buf = readFileSync(path);
  const digest = sha256(buf);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    fail("MANIFEST_ENCODING", "manifest is not valid UTF-8");
  }
  if (text.charCodeAt(0) === 0xfeff) fail("MANIFEST_ENCODING", "manifest has a BOM");
  const rows = [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  lines.forEach((line, i) => {
    if (line.trim() === "") fail("MANIFEST_SYNTAX", `line ${i + 1}: blank line`);
    try {
      rows.push(JSON.parse(line));
    } catch {
      fail("MANIFEST_SYNTAX", `line ${i + 1}: invalid JSON`);
    }
  });
  return { rows, digest, bytes: buf.length };
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isTs = (v) => Number.isSafeInteger(v) && v >= 0;

/**
 * Validate the manifest and expand it into an ordered, fully deterministic plan.
 * Throws ImportError (messages carry line numbers/counts only, never content).
 */
export function buildPlan(recordRows, edgeRows, deps, options = {}) {
  const importId = options.importId ?? "cbrain";
  const origin = options.origin ?? "cbrain";
  const salt = options.salt ?? IMPORT_SALT;
  const reasonPrefix = options.reasonPrefix ?? IMPORT_REASON;
  const actor = Object.freeze({ ...IMPORT_ACTOR, id: options.actorId ?? IMPORT_ACTOR.id });
  const reqId = (...parts) => requestIdWithSalt(salt, importId, ...parts);
  const singleStateAt = options.singleStateAt ?? "created";
  const kinds = new Set(deps.kinds);
  const errors = [];
  const bad = (where, msg) => errors.push(`${where}: ${msg}`);

  const keys = new Map();
  const slugs = new Map();
  const records = [];
  recordRows.forEach((r, idx) => {
    const w = `records line ${idx + 1}`;
    if (!isObj(r)) return bad(w, "not an object");
    for (const f of ["key", "namespace", "slug", "kind", "title", "markdown"])
      if (typeof r[f] !== "string") bad(w, `${f} must be a string`);
    if (typeof r.key !== "string" || r.key === "") return bad(w, "empty key");
    if (!kinds.has(r.kind)) bad(w, "unknown kind");
    if (!isTs(r.createdAt) || !isTs(r.updatedAt)) bad(w, "timestamps must be epoch-ms integers");
    if (typeof r.archived !== "boolean") bad(w, "archived must be boolean");
    if (!isObj(r.metadata)) bad(w, "metadata must be an object");
    else if (r.metadata.origin !== origin || r.metadata.sourceKey !== r.key)
      bad(w, "metadata.origin/sourceKey missing or inconsistent");
    if (!Array.isArray(r.versions)) return bad(w, "versions must be an array");
    r.versions.forEach((v, vi) => {
      if (!isObj(v) || typeof v.key !== "string" || v.key === "") bad(w, `version ${vi}: bad key`);
      else if (typeof v.title !== "string" || typeof v.markdown !== "string" || !isTs(v.at))
        bad(w, `version ${vi}: bad title/markdown/at`);
    });
    if (keys.has(r.key)) bad(w, `duplicate record key (first at line ${keys.get(r.key)})`);
    else keys.set(r.key, idx + 1);
    const sk = `${r.namespace}\0${r.slug}`;
    if (slugs.has(sk)) bad(w, `duplicate namespace+slug (first at line ${slugs.get(sk)})`);
    else slugs.set(sk, idx + 1);
    records.push({ row: r, line: idx + 1 });
  });
  if (errors.length)
    fail(
      "MANIFEST_INVALID",
      errors.slice(0, 50).join("; ") + (errors.length > 50 ? `; +${errors.length - 50} more` : ""),
    );

  const placeholder = "00000000-0000-4000-8000-000000000000";
  const planRecords = [];
  let collapsed = 0;
  let clamped = 0;
  for (const { row: r, line } of records) {
    const w = `records line ${line}`;
    const states = r.versions.map((v) => ({
      title: v.title,
      markdown: v.markdown,
      at: v.at,
      vkey: v.key,
    }));
    states.push({ title: r.title, markdown: r.markdown, at: r.updatedAt, head: true });
    // Collapse consecutive identical states: a patch that changes nothing is refused by the store.
    const groups = [];
    states.forEach((s, si) => {
      const g = groups.at(-1);
      if (g && g.title === s.title && g.markdown === s.markdown) {
        g.members.push(si);
        g.lastAt = Math.max(g.lastAt, s.at);
        if (s.head) g.head = true;
        collapsed++;
      } else
        groups.push({
          title: s.title,
          markdown: s.markdown,
          firstAt: s.at,
          lastAt: s.at,
          members: [si],
          head: !!s.head,
        });
    });
    // History must never run backwards: clamp each step to the one before it.
    let prev = 0;
    const steps = groups.map((g, gi) => {
      let at;
      if (gi === 0)
        at = groups.length === 1 && singleStateAt === "updated" ? r.updatedAt : r.createdAt;
      else at = g.firstAt;
      if (gi === 0 && g.firstAt < at && !g.head) clamped++; // oldest version predates the record's createdAt
      if (at < prev) {
        at = prev;
        clamped++;
      }
      prev = at;
      return { at, group: gi };
    });
    const createCmd = {
      op: "create",
      requestId: reqId("rec", r.key, "0"),
      namespace: r.namespace,
      slug: r.slug,
      title: groups[0].title,
      markdown: groups[0].markdown,
      kind: r.kind,
      visibility: "owner",
      metadata: r.metadata,
      reason: `${reasonPrefix}: create`,
    };
    if (r.occurredOn !== undefined) createCmd.occurredOn = r.occurredOn;
    const patches = groups.slice(1).map((g, gi) => ({
      op: "patch",
      requestId: reqId("rec", r.key, String(gi + 1)),
      title: g.title,
      markdown: g.markdown,
      reason: `${reasonPrefix}: state ${gi + 1}`,
    }));
    let normalizedCreate;
    try {
      normalizedCreate = deps.validateCommand(createCmd);
      for (const p of patches) deps.validateCommand({ ...p, id: placeholder, expectedRevision: 1 });
    } catch (e) {
      bad(w, `store validation: ${String(e.message).slice(0, 160)}`);
      continue;
    }
    // version key -> state group index (revision = index + 1)
    const versionGroup = r.versions.map((v, vi) => ({
      key: v.key,
      group: groups.findIndex((g) => g.members.includes(vi)),
    }));
    planRecords.push({
      line,
      key: r.key,
      namespace: r.namespace,
      slug: r.slug,
      kind: r.kind,
      archived: r.archived,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      occurredOn: r.occurredOn,
      metadata: normalizedCreate.metadata ?? r.metadata,
      head: { title: r.title, markdown: r.markdown },
      createCmd,
      patches,
      steps,
      groups: groups.map((g) => ({ title: g.title, markdown: g.markdown })),
      versionGroup,
      stateCount: groups.length,
      lastStateAt: steps.at(-1).at,
      archiveCmd: r.archived
        ? {
            op: "archive",
            requestId: reqId("arc", r.key),
            reason: `${reasonPrefix}: archive`,
          }
        : null,
    });
  }

  // edges
  const byKey = new Map(planRecords.map((r) => [r.key, r]));
  const ekeys = new Map();
  const active = new Map();
  const planEdges = [];
  const skippedEdges = { self: 0, duplicateActive: 0 };
  const lenient = options.skipUnwritableEdges === true;
  edgeRows.forEach((e, idx) => {
    const w = `edges line ${idx + 1}`;
    if (!isObj(e)) return bad(w, "not an object");
    for (const f of ["key", "from", "to", "predicate", "label"])
      if (typeof e[f] !== "string") bad(w, `${f} must be a string`);
    if (!isTs(e.at)) bad(w, "at must be epoch-ms integer");
    if (typeof e.key !== "string" || e.key === "") return bad(w, "empty key");
    if (ekeys.has(e.key)) return bad(w, `duplicate edge key (first at line ${ekeys.get(e.key)})`);
    ekeys.set(e.key, idx + 1);
    const from = byKey.get(e.from);
    const to = byKey.get(e.to);
    if (!from || !to) return bad(w, "endpoint does not reference a manifest record");
    if (from === to) return lenient ? void skippedEdges.self++ : bad(w, "self edge");
    const cmd = {
      op: "link",
      requestId: reqId("edge", e.key),
      toId: placeholder.replace(/0$/, "1"),
      predicate: e.predicate,
      visibility: "owner",
      reason: `${reasonPrefix}: edge at ${e.at}`,
    };
    if (e.label !== "") cmd.label = e.label;
    if (e.validFrom !== undefined) cmd.validFrom = e.validFrom;
    if (e.validTo !== undefined) cmd.validTo = e.validTo;
    let n;
    try {
      n = deps.validateCommand({ ...cmd, id: placeholder, expectedRevision: 1 });
    } catch (er) {
      return bad(w, `store validation: ${String(er.message).slice(0, 160)}`);
    }
    const ak = [from.key, to.key, n.predicate, n.validFrom ?? ""].join("\0");
    if (active.has(ak) && lenient) return void skippedEdges.duplicateActive++;
    if (active.has(ak))
      return bad(
        w,
        `duplicate active edge (same endpoints/predicate/start as line ${active.get(ak)})`,
      );
    active.set(ak, idx + 1);
    planEdges.push({ line: idx + 1, key: e.key, at: e.at, from, to, cmd, normalized: n });
  });
  if (errors.length)
    fail(
      "MANIFEST_INVALID",
      errors.slice(0, 50).join("; ") + (errors.length > 50 ? `; +${errors.length - 50} more` : ""),
    );

  // Deterministic order: records by creation date; edges by their own date. Ties by key (code point order).
  planRecords.sort((a, b) => a.createdAt - b.createdAt || cmp(a.key, b.key));
  planEdges.sort((a, b) => a.at - b.at || cmp(a.key, b.key));
  return {
    importId,
    actor,
    records: planRecords,
    edges: planEdges,
    byKey,
    collapsed,
    clamped,
    skippedEdges,
  };
}

// ---------- db reads ----------
const q = (db, sql, ...args) => db.prepare(sql).all(...args);
const one = (db, sql, ...args) => db.prepare(sql).get(...args);

export function checkSchema(db) {
  const tables = new Set(
    q(db, "SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name),
  );
  for (const t of AUTHORED_TABLES)
    if (!tables.has(t))
      fail("SCHEMA", `table ${t} missing: the database is not at the deployed authored schema`);
  for (const [t, cols] of Object.entries(REQUIRED_COLUMNS)) {
    const have = new Set(q(db, "SELECT name FROM pragma_table_info(?)", t).map((r) => r.name));
    for (const c of cols) if (!have.has(c)) fail("SCHEMA", `column ${t}.${c} missing`);
  }
  const ic = db.pragma("integrity_check", { simple: true });
  if (ic !== "ok") fail("SCHEMA", "integrity_check failed");
}

function receipt(db, actorId, requestId) {
  return one(
    db,
    "SELECT input_digest, page_id, revision, change_seq, created_at FROM authored_receipts WHERE actor_id = ? AND request_id = ?",
    actorId,
    requestId,
  );
}

/** Hash of everything the import must not touch. */
export function fingerprint(db, { mode = "full", actorId = IMPORT_ACTOR.id } = {}) {
  const importPages = new Set(
    q(db, "SELECT DISTINCT page_id FROM authored_receipts WHERE actor_id = ?", actorId).map(
      (r) => r.page_id,
    ),
  );
  const master = q(
    db,
    "SELECT name, sql, type FROM sqlite_master WHERE type='table' ORDER BY name",
  );
  const virtual = master
    .filter((t) => /^\s*CREATE\s+VIRTUAL/i.test(t.sql ?? ""))
    .map((t) => t.name);
  const skip = (n) =>
    n.startsWith("sqlite_") || virtual.some((v) => n === v || n.startsWith(`${v}_`));
  const out = { tables: {}, importPages: importPages.size };
  const replacer = (_k, v) =>
    typeof v === "bigint" ? `${v}n` : Buffer.isBuffer(v) ? `x'${v.toString("hex")}` : v;
  const hashRows = (sql, filter) => {
    const h = createHash("sha256");
    let n = 0;
    const st = db.prepare(sql);
    st.safeIntegers(true);
    for (const row of st.raw(true).iterate()) {
      if (filter && !filter(row)) continue;
      h.update(JSON.stringify(row, replacer));
      h.update("\n");
      n++;
    }
    return { rows: n, sha256: h.digest("hex") };
  };
  for (const t of master) {
    if (skip(t.name) || AUTHORED_TABLES.includes(t.name)) continue;
    if (mode === "counts")
      out.tables[t.name] = { rows: one(db, `SELECT count(*) c FROM "${t.name}"`).c };
    else out.tables[t.name] = hashRows(`SELECT * FROM "${t.name}"`);
  }
  const notImport = (idx) => (row) => !importPages.has(row[idx]);
  const cols = (t) => q(db, "SELECT name FROM pragma_table_info(?)", t).map((c) => c.name);
  const pick = (t, col) => cols(t).indexOf(col);
  out.tables.authored_pages = hashRows(
    "SELECT * FROM authored_pages",
    notImport(pick("authored_pages", "id")),
  );
  out.tables.authored_revisions = hashRows(
    "SELECT * FROM authored_revisions",
    notImport(pick("authored_revisions", "page_id")),
  );
  out.tables.authored_events = hashRows(
    "SELECT * FROM authored_events",
    notImport(pick("authored_events", "page_id")),
  );
  const ra = pick("authored_receipts", "actor_id");
  out.tables.authored_receipts = hashRows(
    "SELECT * FROM authored_receipts",
    (row) => row[ra] !== actorId,
  );
  const ef = pick("authored_edges", "from_page_id");
  const et = pick("authored_edges", "to_page_id");
  out.tables.authored_edges = hashRows(
    "SELECT * FROM authored_edges",
    (row) => !importPages.has(row[ef]) && !importPages.has(row[et]),
  );
  out.digest = sha256(canon(out.tables));
  return out;
}

// ---------- map rebuilt purely from receipts ----------
/** import-map.json derived only from the manifest plan + receipts/edges in the DB. */
export function rebuildMap(db, plan, { allowPartial = false } = {}) {
  const records = [];
  const edges = [];
  const revOf = new Map();
  const missing = { records: 0, edges: 0 };
  for (const r of [...plan.records].sort((a, b) => cmp(a.key, b.key))) {
    const c = receipt(db, plan.actor.id, r.createCmd.requestId);
    if (!c) {
      missing.records++;
      continue;
    }
    const groupRev = [c.revision];
    let incomplete = false;
    for (const p of r.patches) {
      const pr = receipt(db, plan.actor.id, p.requestId);
      if (!pr || pr.page_id !== c.page_id) incomplete = true;
      else groupRev.push(pr.revision);
    }
    let finalRev = groupRev.at(-1);
    for (const e of plan.edges.filter((e) => e.from === r)) {
      const er = receipt(db, plan.actor.id, e.cmd.requestId);
      if (er && er.page_id === c.page_id) finalRev = Math.max(finalRev, er.revision);
      else if (!allowPartial) incomplete = true;
    }
    let archived = false;
    if (r.archiveCmd) {
      const ar = receipt(db, plan.actor.id, r.archiveCmd.requestId);
      if (ar && ar.page_id === c.page_id) {
        finalRev = Math.max(finalRev, ar.revision);
        archived = true;
      } else incomplete = true;
    }
    if (incomplete && !allowPartial)
      fail("MAP_INCOMPLETE", "receipts missing for a record's steps");
    revOf.set(r.key, { id: c.page_id, groupRev });
    records.push({
      key: r.key,
      id: c.page_id,
      revision: finalRev,
      versions: r.versionGroup.map((v) => ({ key: v.key, revision: groupRev[v.group] })),
      archived,
    });
  }
  for (const e of [...plan.edges].sort((a, b) => cmp(a.key, b.key))) {
    const row = one(
      db,
      "SELECT id FROM authored_edges WHERE actor_id = ? AND request_id = ?",
      plan.actor.id,
      e.cmd.requestId,
    );
    if (row) edges.push({ key: e.key, id: row.id });
    else missing.edges++;
  }
  if ((missing.records || missing.edges) && !allowPartial)
    fail(
      "MAP_INCOMPLETE",
      `${missing.records} record(s) and ${missing.edges} edge(s) have no receipt`,
    );
  return { records, edges };
}

// ---------- the run ----------
/**
 * @param {object} p
 * @param db        better-sqlite3 handle to an OFFLINE, isolated database
 * @param deps      gateway functions (applyAuthoredCommand, validateCommand, commandDigest, readAuthored, kinds)
 * @param plan      from buildPlan
 * @param commit    false = full rehearsal then ROLLBACK
 */
export function executePlan({
  db,
  deps,
  plan,
  commit = false,
  fingerprintMode = "full",
  onStep = () => {},
  onExisting = "fail",
}) {
  const stats = {
    recordsCreated: 0,
    recordsReplayed: 0,
    patches: 0,
    patchesReplayed: 0,
    links: 0,
    linksReplayed: 0,
    archives: 0,
    archivesReplayed: 0,
    versionsCollapsedNoop: plan.collapsed,
    timestampsClamped: plan.clamped,
    skippedExisting: 0,
  };
  let stepNo = 0;
  const step = (kind) => onStep(++stepNo, kind);
  let result;
  const txn = db.transaction(() => {
    checkSchema(db);
    const before = fingerprint(db, { mode: fingerprintMode, actorId: plan.actor.id });
    const rev = new Map(); // key -> {id, revision, lastAt}
    const skip = new Set();
    // collisions with unrelated pages
    for (const r of plan.records) {
      const existing = one(
        db,
        "SELECT id FROM authored_pages WHERE namespace = ? AND slug = ?",
        r.namespace,
        r.slug,
      );
      const mine = receipt(db, plan.actor.id, r.createCmd.requestId);
      if (existing && !mine) {
        if (onExisting === "skip") {
          skip.add(r.key);
          stats.skippedExisting++;
        } else
          fail(
            "COLLISION",
            `records line ${r.line}: namespace+slug already used by a page this importer did not create`,
          );
      }
      if (mine && existing && existing.id !== mine.page_id)
        fail("COLLISION", `records line ${r.line}: receipt and page disagree`);
    }
    const apply = (cmd, at) => deps.applyAuthoredCommand(db, plan.actor, cmd, true, () => at);
    // Stage 1: create + states, oldest first
    for (const r of plan.records) {
      if (skip.has(r.key)) continue;
      step("create");
      const c = apply(r.createCmd, r.steps[0].at);
      if (c.replayed) stats.recordsReplayed++;
      else stats.recordsCreated++;
      let id = c.page.id,
        revision = c.page.revision;
      r.patches.forEach((p, i) => {
        step("patch");
        const res = apply({ ...p, id, expectedRevision: revision }, r.steps[i + 1].at);
        if (res.replayed) stats.patchesReplayed++;
        else stats.patches++;
        revision = res.page.revision;
      });
      rev.set(r.key, { id, revision });
    }
    // Stage 2: links in date order. Each bumps the source revision; its time is the source's own last
    // state time so the page's dates are not distorted by the order links were authored in.
    for (const e of plan.edges) {
      if (skip.has(e.from.key) || skip.has(e.to.key)) continue;
      const s = rev.get(e.from.key),
        t = rev.get(e.to.key);
      step("link");
      const res = apply(
        { ...e.cmd, id: s.id, toId: t.id, expectedRevision: s.revision },
        e.from.lastStateAt,
      );
      if (res.replayed) stats.linksReplayed++;
      else stats.links++;
      s.revision = res.page.revision;
    }
    // Stage 3: archive last (an archived page can be neither linked from nor to).
    for (const r of plan.records) {
      if (skip.has(r.key) || !r.archiveCmd) continue;
      const s = rev.get(r.key);
      step("archive");
      const res = apply({ ...r.archiveCmd, id: s.id, expectedRevision: s.revision }, r.lastStateAt);
      if (res.replayed) stats.archivesReplayed++;
      else stats.archives++;
      s.revision = res.page.revision;
    }
    const after = fingerprint(db, { mode: fingerprintMode, actorId: plan.actor.id });
    if (before.digest !== after.digest)
      fail("UNRELATED_ROWS_CHANGED", "rows outside the import changed");
    const effective = skip.size
      ? {
          ...plan,
          records: plan.records.filter((r) => !skip.has(r.key)),
          edges: plan.edges.filter((e) => !skip.has(e.from.key) && !skip.has(e.to.key)),
        }
      : plan;
    const map = rebuildMap(db, effective);
    const verification = verifyAll(db, deps, effective, map);
    result = {
      stats,
      map,
      verification,
      unrelatedFingerprint: before.digest,
      unrelatedTables: Object.keys(before.tables).length,
    };
    if (!commit) throw new DryRunRollback(result);
    return result;
  });
  try {
    txn.immediate();
  } catch (e) {
    if (e instanceof DryRunRollback) return { ...e.result, committed: false };
    throw e;
  }
  return { ...result, committed: true };
}

// ---------- verification ----------
const jsonEq = (a, b) => canon(a) === canon(b);

/** Full read-only check of the DB against the plan. Throws ImportError listing aggregate failure counts. */
export function verifyAll(db, deps, plan, map) {
  const problems = {};
  const note = (k) => (problems[k] = (problems[k] ?? 0) + 1);
  const byKey = new Map(map.records.map((m) => [m.key, m]));
  const idOf = new Map(map.records.map((m) => [m.key, m.id]));
  const counts = {
    recordsChecked: 0,
    revisionsChecked: 0,
    receiptsChecked: 0,
    edgesChecked: 0,
    visibilityProbes: 0,
    headsMatched: 0,
  };
  const expectedEdgesFrom = new Map();
  for (const e of plan.edges)
    (
      expectedEdgesFrom.get(e.from.key) ?? expectedEdgesFrom.set(e.from.key, []).get(e.from.key)
    ).push(e);
  const checkReceipt = (cmdLike, pageId, revision) => {
    counts.receiptsChecked++;
    const rc = receipt(db, plan.actor.id, cmdLike.requestId);
    if (!rc || rc.page_id !== pageId || rc.revision !== revision) return note("receipt_mismatch");
    const rv = one(
      db,
      "SELECT digest, request_id, actor_id FROM authored_revisions WHERE page_id = ? AND revision = ?",
      pageId,
      revision,
    );
    if (
      !rv ||
      rv.digest !== rc.input_digest ||
      rv.request_id !== cmdLike.requestId ||
      rv.actor_id !== plan.actor.id
    )
      note("revision_receipt_mismatch");
    if (
      !one(
        db,
        "SELECT 1 x FROM authored_events WHERE seq = ? AND page_id = ? AND revision = ?",
        rc.change_seq,
        pageId,
        revision,
      )
    )
      note("event_missing");
  };
  for (const r of plan.records) {
    counts.recordsChecked++;
    const m = byKey.get(r.key);
    if (!m) {
      note("record_not_in_map");
      continue;
    }
    const row = one(db, "SELECT * FROM authored_pages WHERE id = ?", m.id);
    if (!row) {
      note("page_missing");
      continue;
    }
    // Head as imported. A page edited after the import (current revision beyond the imported one) is
    // never an error: it is compared at its imported revision and counted.
    const edited = row.revision > m.revision;
    let shown = row,
      shownAt = row.updated_at,
      shownArchived = row.archived === 1;
    if (edited) {
      counts.editedSince = (counts.editedSince ?? 0) + 1;
      const at = one(
        db,
        "SELECT title, markdown, archived, created_at FROM authored_revisions WHERE page_id = ? AND revision = ?",
        m.id,
        m.revision,
      );
      if (!at) {
        note("imported_revision_missing");
        continue;
      }
      shown = { ...row, title: at.title, markdown: at.markdown, revision: m.revision };
      shownAt = at.created_at;
      shownArchived = at.archived === 1;
    }
    const ok =
      row.namespace === r.namespace &&
      row.slug === r.slug &&
      row.kind === r.kind &&
      row.visibility === "owner" &&
      shown.title === r.head.title &&
      shown.markdown === r.head.markdown &&
      (row.occurred_on ?? undefined) === r.occurredOn &&
      jsonEq(JSON.parse(row.metadata), r.metadata) &&
      shownArchived === r.archived &&
      shown.revision === m.revision &&
      row.created_at === r.steps[0].at;
    if (ok) counts.headsMatched++;
    else note("head_mismatch");
    if (shownAt !== r.lastStateAt) note("updated_at_unexpected");
    // Every state revision carries exactly the group's content and time.
    r.groups.forEach((g, gi) => {
      counts.revisionsChecked++;
      const rv = one(
        db,
        "SELECT * FROM authored_revisions WHERE page_id = ? AND revision = ?",
        m.id,
        gi + 1,
      );
      if (
        !rv ||
        rv.title !== g.title ||
        rv.markdown !== g.markdown ||
        rv.archived !== 0 ||
        rv.created_at !== r.steps[gi].at ||
        rv.op !== (gi === 0 ? "create" : "patch")
      )
        note("state_revision_mismatch");
      checkReceipt(gi === 0 ? r.createCmd : r.patches[gi - 1], m.id, gi + 1);
    });
    r.versionGroup.forEach((v, vi) => {
      if (m.versions[vi]?.key !== v.key || m.versions[vi].revision !== v.group + 1)
        note("version_map_mismatch");
    });
    if (m.versions.length !== r.versionGroup.length) note("version_map_length");
    // Edges out of this record
    const exp = expectedEdgesFrom.get(r.key) ?? [];
    let linkRevs = r.stateCount + 0;
    const sorted = exp; // already in plan (date) order
    for (const e of sorted) {
      linkRevs++;
      counts.revisionsChecked++;
      const rv = one(
        db,
        "SELECT * FROM authored_revisions WHERE page_id = ? AND revision = ?",
        m.id,
        linkRevs,
      );
      const head = r.groups.at(-1);
      if (
        !rv ||
        rv.op !== "link" ||
        rv.title !== head.title ||
        rv.markdown !== head.markdown ||
        rv.created_at !== r.lastStateAt
      )
        note("link_revision_mismatch");
      checkReceipt(e.cmd, m.id, linkRevs);
    }
    if (r.archiveCmd) {
      linkRevs++;
      counts.revisionsChecked++;
      const rv = one(
        db,
        "SELECT * FROM authored_revisions WHERE page_id = ? AND revision = ?",
        m.id,
        linkRevs,
      );
      if (!rv || rv.op !== "archive" || rv.archived !== 1) note("archive_revision_mismatch");
      checkReceipt(r.archiveCmd, m.id, linkRevs);
    }
    if (linkRevs !== m.revision) note("revision_count_mismatch");
    if (
      one(
        db,
        "SELECT count(*) c FROM authored_revisions WHERE page_id = ? AND revision <= ?",
        m.id,
        m.revision,
      ).c !== linkRevs
    )
      note("extra_revisions");
    // Visibility: owner reads it; a namespace-granted non-owner does not.
    try {
      const got = deps.readAuthored(db, plan.actor, { op: "get", id: m.id }, true).page;
      if (got.visibility !== "owner" || got.id !== m.id) note("owner_read_wrong");
    } catch {
      note("owner_cannot_read");
    }
    counts.visibilityProbes++;
    try {
      deps.readAuthored(
        db,
        { id: "probe", owner: false, namespaces: [r.namespace], write: false },
        { op: "get", id: m.id },
        true,
      );
      note("non_owner_can_read");
    } catch (e) {
      if (!String(e.message).includes("AUTHORED_NOT_FOUND")) note("probe_unexpected_error");
    }
  }
  const mapEdges = new Map(map.edges.map((e) => [e.key, e.id]));
  for (const e of plan.edges) {
    counts.edgesChecked++;
    const id = mapEdges.get(e.key);
    const row = id && one(db, "SELECT * FROM authored_edges WHERE id = ?", id);
    if (!row) {
      note("edge_missing");
      continue;
    }
    const n = e.normalized;
    const fromId = idOf.get(e.from.key),
      toId = idOf.get(e.to.key);
    if (
      row.from_page_id !== fromId ||
      row.to_page_id !== toId ||
      row.predicate !== n.predicate ||
      row.label !== (n.label ?? null) ||
      (row.valid_from ?? undefined) !== n.validFrom ||
      (row.valid_to ?? undefined) !== n.validTo ||
      row.visibility !== "owner" ||
      row.retired_at !== null ||
      row.actor_id !== plan.actor.id ||
      row.request_id !== e.cmd.requestId ||
      row.created_at !== e.from.lastStateAt
    )
      note("edge_mismatch");
  }
  // Nothing extra in the importer's footprint.
  const pagesByImporter = one(
    db,
    "SELECT count(DISTINCT page_id) c FROM authored_receipts WHERE actor_id = ?",
    plan.actor.id,
  ).c;
  const edgesByImporter = one(
    db,
    "SELECT count(*) c FROM authored_edges WHERE actor_id = ?",
    plan.actor.id,
  ).c;
  if (pagesByImporter !== plan.records.length) note("importer_page_count");
  if (edgesByImporter !== plan.edges.length) note("importer_edge_count");
  const ok = Object.keys(problems).length === 0;
  const out = { ok, counts, problems };
  if (!ok) fail("VERIFY_FAILED", JSON.stringify(problems));
  return out;
}

// ---------- export & roundtrip ----------
/** Re-derive normalized records/edges from the database (collapsed state history), using the map. */
export function exportFromDb(db, plan, map) {
  const records = [];
  for (const m of [...map.records].sort((a, b) => cmp(a.key, b.key))) {
    const row = one(db, "SELECT * FROM authored_pages WHERE id = ?", m.id);
    if (!row) fail("EXPORT", "mapped page missing");
    const revs = q(
      db,
      "SELECT revision, op, title, markdown, created_at FROM authored_revisions WHERE page_id = ? AND revision <= ? ORDER BY revision",
      m.id,
      m.revision,
    );
    const states = revs.filter((r) => r.op === "create" || r.op === "patch");
    const head = states.at(-1);
    const rec = {
      key: JSON.parse(row.metadata).sourceKey,
      namespace: row.namespace,
      slug: row.slug,
      kind: row.kind,
      title: head.title,
      markdown: head.markdown,
      metadata: JSON.parse(row.metadata),
      createdAt: row.created_at,
      updatedAt: head.created_at,
      archived: revs.some((r) => r.op === "archive"),
      versions: states
        .slice(0, -1)
        .map((s) => ({ title: s.title, markdown: s.markdown, at: s.created_at })),
    };
    if (row.occurred_on !== null) rec.occurredOn = row.occurred_on;
    records.push(rec);
  }
  const keyOfId = new Map(map.records.map((m) => [m.id, m.key]));
  const edges = [];
  for (const m of [...map.edges].sort((a, b) => cmp(a.key, b.key))) {
    const e = one(db, "SELECT * FROM authored_edges WHERE id = ?", m.id);
    if (!e) fail("EXPORT", "mapped edge missing");
    const x = {
      key: m.key,
      from: keyOfId.get(e.from_page_id),
      to: keyOfId.get(e.to_page_id),
      predicate: e.predicate,
      label: e.label,
      at: e.created_at,
    };
    if (e.valid_from) x.validFrom = e.valid_from;
    if (e.valid_to) x.validTo = e.valid_to;
    edges.push(x);
  }
  return { records, edges };
}

/** Compare an export with what the manifest should have produced (collapsed, normalized). */
export function roundtrip(exported, plan) {
  const bad = { records: 0, edges: 0 };
  const byKey = new Map(exported.records.map((r) => [r.key, r]));
  for (const r of plan.records) {
    const x = byKey.get(r.key);
    const expectVersions = r.groups
      .slice(0, -1)
      .map((g, i) => ({ title: g.title, markdown: g.markdown, at: r.steps[i].at }));
    const headGroupIsHead = true;
    const same =
      x &&
      x.namespace === r.namespace &&
      x.slug === r.slug &&
      x.kind === r.kind &&
      x.title === r.head.title &&
      x.markdown === r.head.markdown &&
      x.archived === r.archived &&
      x.occurredOn === r.occurredOn &&
      jsonEq(x.metadata, r.metadata) &&
      x.createdAt === r.steps[0].at &&
      x.updatedAt === r.steps.at(-1).at &&
      jsonEq(x.versions, expectVersions) &&
      headGroupIsHead;
    if (!same) bad.records++;
  }
  if (exported.records.length !== plan.records.length) bad.records++;
  const eByKey = new Map(exported.edges.map((e) => [e.key, e]));
  for (const e of plan.edges) {
    const x = eByKey.get(e.key);
    const n = e.normalized;
    if (
      !x ||
      x.from !== e.from.key ||
      x.to !== e.to.key ||
      x.predicate !== n.predicate ||
      x.label !== (n.label ?? null) ||
      x.validFrom !== n.validFrom ||
      x.validTo !== n.validTo
    )
      bad.edges++;
  }
  if (exported.edges.length !== plan.edges.length) bad.edges++;
  if (bad.records || bad.edges) fail("ROUNDTRIP", JSON.stringify(bad));
  return { ok: true, records: exported.records.length, edges: exported.edges.length };
}
