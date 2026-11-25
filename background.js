importScripts('gemini.js', 'profile.js', 'decision.js', 'condense.js', 'screen.js');

const LOG_JOB_SYSTEM = `Extract job details from this page. Respond ONLY with valid JSON, no markdown, no backticks:
{"company": "string", "title": "string", "notes": "string (req ID if found, or internship term, or empty string)"}`;

// Response schema forces Gemini's JSON mode, so the reply always parses.
const LOG_JOB_SCHEMA = {
  type: 'OBJECT',
  properties: {
    company: { type: 'STRING' },
    title: { type: 'STRING' },
    notes: { type: 'STRING' }
  },
  required: ['company', 'title', 'notes']
};

function getStorage(keys) {
  return new Promise((resolve) => {
    chrome.storage.local.get(keys, (items) => resolve(items || {}));
  });
}

function getAuthToken(interactive) {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive }, (token) => {
      if (chrome.runtime.lastError || !token) {
        reject(new Error(chrome.runtime.lastError?.message || 'Failed to get auth token.'));
        return;
      }
      resolve(token);
    });
  });
}

function todayMMDDYYYY() {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${mm}/${dd}/${yyyy}`;
}

function colIndexToA1(idx) {
  let s = '';
  let n = idx;
  while (n >= 0) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  }
  return s;
}

function quoteSheetTitle(title) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(title)
    ? title
    : `'${String(title).replace(/'/g, "''")}'`;
}

async function fetchSpreadsheetMeta(token, sheetId) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=sheets(properties(title),tables)`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    let msg = `Sheets metadata fetch failed (${res.status})`;
    try {
      const j = JSON.parse(errBody);
      if (j?.error?.message) msg = j.error.message;
    } catch (_) { /* ignore */ }
    throw new Error(msg);
  }
  return res.json();
}

function findTableRange(meta, tableName) {
  const target = String(tableName).trim().toLowerCase();
  const tablesSeen = [];
  for (const sheet of (meta?.sheets || [])) {
    const sheetTitle = sheet?.properties?.title || '';
    for (const t of (sheet?.tables || [])) {
      const tName = t?.name || t?.displayName || '';
      if (tName) tablesSeen.push(tName);
      if (tName.toLowerCase() === target) {
        const r = t?.range || {};
        const sCol = r.startColumnIndex ?? 0;
        const eCol = (r.endColumnIndex ?? (sCol + 1)) - 1;
        const sRow = (r.startRowIndex ?? 0) + 1;
        const eRow = r.endRowIndex ?? sRow;
        return {
          range: `${quoteSheetTitle(sheetTitle)}!${colIndexToA1(sCol)}${sRow}:${colIndexToA1(eCol)}${eRow}`,
          tablesSeen
        };
      }
    }
  }
  return { range: null, tablesSeen };
}

const HTML_ENTITIES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", mdash: '—', ndash: '–',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', bull: '•', middot: '·'
};

function decodeHtmlEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(code) || code < 1 || code > 0x10ffff) return m;
      return String.fromCodePoint(code);
    }
    const v = HTML_ENTITIES[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}

// An escaped tag ("&lt;p", "&lt;/div") with no raw tag anywhere: the whole
// string is entity-escaped HTML.
const ESCAPED_TAG_RE = /&lt;\s*\/?\s*[a-z][a-z0-9]*(?:\s|\/|&gt;|>)/i;
const RAW_TAG_RE = /<\s*\/?\s*[a-z][a-z0-9]*\b[^>]*>/i;

// Strip tags without a DOM (service workers have no DOMParser). Greenhouse
// sends its content entity-escaped ("&lt;p&gt;"), so such input is decoded
// BEFORE tags are stripped, or the tags would survive as text. Raw HTML
// (Lever) is not pre-decoded: its "&lt;1 year" is text, not a tag.
function htmlToText(html) {
  let s = String(html || '');
  if (ESCAPED_TAG_RE.test(s) && !RAW_TAG_RE.test(s)) s = decodeHtmlEntities(s);
  s = s.replace(/<\s*(script|style|noscript)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ');
  // Tracking pixels and images carry no text.
  s = s.replace(/<\s*img\b[^>]*>/gi, ' ');
  s = s.replace(/<\s*li\b[^>]*>/gi, '\n- ');
  s = s.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  s = s.replace(/<\s*\/?\s*(?:p|div|h[1-6]|ul|ol|li|tr|table|section|article|header|footer|blockquote)\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  // A second pass for text-level entities that were themselves escaped.
  s = decodeHtmlEntities(s);
  return s.replace(/[ \t\f\v ]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const ATS_FETCH_TIMEOUT_MS = 8000;

async function fetchAtsJson(url, label) {
  const u = new URL(url);
  if (!isAllowedRemote(u)) throw new Error(`${label} host not allowed`);
  // Short timeout: on failure we fall back to the scraped text, so a slow
  // ATS shouldn't hold up the whole check.
  const res = await fetch(u.href, {
    headers: { Accept: 'application/json' },
    credentials: 'omit',
    signal: AbortSignal.timeout(ATS_FETCH_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`${label} API ${res.status}`);
  return res.json();
}

// Greenhouse custom fields worth sending; the rest (hiring manager, sort keys) is noise.
const GREENHOUSE_METADATA_RE = /employment type|time type|job type|pay|salary|compensation|clearance|citizen|visa|sponsor|authori[sz]|remote|workplace|location type/i;

function greenhouseMetadataValue(v) {
  if (v == null || v === '') return '';
  if (Array.isArray(v)) return v.map(greenhouseMetadataValue).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    const min = v.min_value ?? v.min;
    const max = v.max_value ?? v.max;
    if (min == null && max == null) return '';
    return `${[min, max].filter((x) => x != null).join(' - ')} ${v.unit || v.currency || ''}`.trim();
  }
  return String(v).trim();
}

// Fetch a Greenhouse-hosted JD via the public boards API. Works for postings
// embedded into a company's own careers site through a cross-origin iframe,
// which we otherwise can't scrape. Returns plain text, or throws.
async function fetchGreenhouseJd({ boardToken, jobId, eu = false }) {
  const host = eu ? 'boards-api.eu.greenhouse.io' : 'boards-api.greenhouse.io';
  const data = await fetchAtsJson(
    `https://${host}/v1/boards/${encodeURIComponent(boardToken)}/jobs/${encodeURIComponent(jobId)}?content=true`,
    `Greenhouse board "${boardToken}" job ${jobId}:`
  );
  const body = htmlToText(data?.content || '');
  if (!body) throw new Error('Greenhouse API returned no job content.');
  const lines = [];
  if (data?.title) lines.push(`Job Title: ${data.title}`);
  if (data?.company_name) lines.push(`Company: ${data.company_name}`);
  if (data?.location?.name) lines.push(`Location: ${data.location.name}`);
  const depts = (Array.isArray(data?.departments) ? data.departments : []).map((d) => d && d.name).filter(Boolean);
  if (depts.length) lines.push(`Department: ${depts.join(', ')}`);
  for (const m of Array.isArray(data?.metadata) ? data.metadata : []) {
    const name = String(m?.name || '').trim();
    const value = greenhouseMetadataValue(m?.value);
    if (name && value && name.length <= 60 && GREENHOUSE_METADATA_RE.test(name)) lines.push(`${name}: ${value.slice(0, 200)}`);
  }
  return [lines.join('\n'), body].filter(Boolean).join('\n\n');
}

// Fetch a Lever posting via the public postings API (api.lever.co or the EU host).
async function fetchLeverJd({ company, id, eu = false }) {
  const host = eu ? 'api.eu.lever.co' : 'api.lever.co';
  const data = await fetchAtsJson(
    `https://${host}/v0/postings/${encodeURIComponent(company)}/${encodeURIComponent(id)}`,
    `Lever "${company}" posting ${id}:`
  );
  const cat = data?.categories || {};
  const lines = [];
  if (data?.text) lines.push(`Job Title: ${data.text}`);
  lines.push(`Company: ${company}`);
  const locs = Array.isArray(cat.allLocations) && cat.allLocations.length ? cat.allLocations : [cat.location].filter(Boolean);
  if (locs.length) lines.push(`Location: ${locs.join('; ')}`);
  if (data?.country) lines.push(`Country: ${data.country}`);
  if (cat.commitment) lines.push(`Commitment: ${cat.commitment}`);
  if (cat.team) lines.push(`Team: ${cat.team}`);
  if (data?.workplaceType && data.workplaceType !== 'unspecified') lines.push(`Workplace: ${data.workplaceType}`);
  const sr = data?.salaryRange;
  if (sr && (sr.min != null || sr.max != null)) {
    const interval = String(sr.interval || '').replace(/-/g, ' ');
    lines.push(`Salary: ${[sr.min, sr.max].filter((x) => x != null).join('-')} ${sr.currency || ''} ${interval}`.replace(/\s+/g, ' ').trim());
  }
  const parts = [lines.join('\n')];
  // description (HTML) keeps the heading breaks that descriptionPlain glues together.
  const desc = htmlToText(data?.description || data?.descriptionBody || '');
  if (desc) parts.push(desc);
  for (const list of Array.isArray(data?.lists) ? data.lists : []) {
    const items = htmlToText(list?.content || '');
    const heading = String(list?.text || '').trim();
    if (items) parts.push(heading ? `${heading}:\n${items}` : items);
  }
  const additional = htmlToText(data?.additional || '');
  if (additional) parts.push(additional);
  if (parts.length < 2) throw new Error('Lever API returned no job content.');
  return parts.join('\n\n');
}

const ATS_BOARD_RE = /^[A-Za-z0-9_.-]{1,100}$/;

// Validated fetcher for the ref a content script sent, or null.
function atsFetcherFor(payload) {
  const ref = payload && payload.atsRef;
  if (ref && typeof ref === 'object') {
    if (ref.kind === 'greenhouse' && ATS_BOARD_RE.test(String(ref.board || '')) && /^\d{1,20}$/.test(String(ref.id || ''))) {
      return { label: 'Greenhouse', run: () => fetchGreenhouseJd({ boardToken: String(ref.board), jobId: String(ref.id), eu: Boolean(ref.eu) }) };
    }
    if (ref.kind === 'lever' && ATS_BOARD_RE.test(String(ref.company || '')) && /^[A-Za-z0-9-]{8,64}$/.test(String(ref.id || ''))) {
      return { label: 'Lever', run: () => fetchLeverJd({ company: String(ref.company), id: String(ref.id), eu: Boolean(ref.eu) }) };
    }
  }
  const gh = payload && payload.greenhouseRef;
  if (gh && gh.boardToken && gh.jobId && ATS_BOARD_RE.test(String(gh.boardToken)) && /^\d{1,20}$/.test(String(gh.jobId))) {
    return { label: 'Greenhouse', run: () => fetchGreenhouseJd({ boardToken: String(gh.boardToken), jobId: String(gh.jobId) }) };
  }
  return null;
}

// Prefer the ATS API text (atsRef, or the older greenhouseRef from embeds)
// over the scraped page; fall back to the scraped text on any failure so
// behavior degrades gracefully rather than erroring.
async function resolveJdText(payload, maxChars) {
  const scraped = (payload && typeof payload.text === 'string' && payload.text) || '';
  const fetcher = atsFetcherFor(payload);
  if (fetcher) {
    try {
      const text = await fetcher.run();
      if (text && text.trim()) return text.slice(0, maxChars);
    } catch (e) {
      console.warn(`[JobFilter] ${fetcher.label} JD fetch failed, using scraped text:`, e?.message || e);
    }
  }
  return scraped.slice(0, maxChars);
}

const NO_API_KEY_MESSAGE = 'Set your API key in Options (right-click extension icon → Options)';
const NO_JD_MESSAGE = 'Couldn\'t read this job\'s description';
const SCREEN_MIN_JD_CHARS = 150;
// Raw text taken from the page / ATS before condensing (condense.js trims it
// to CHECK_JD_CONDENSE_CHARS for the model). Generous, so ITAR / citizenship
// text late in a long API posting is never cut before the condenser sees it.
const CHECK_JD_MAX_CHARS = 60000;

// ---------- Candidate profile ----------

async function getScreeningContext() {
  const { geminiApiKey, candidateProfile } = await getStorage(['geminiApiKey', 'candidateProfile']);
  // Hash what is actually sent, so an edit past the cap doesn't redo every verdict.
  const profileText = resolveCandidateProfile(candidateProfile).slice(0, CANDIDATE_PROFILE_MAX_CHARS).trim();
  return { apiKey: (geminiApiKey || '').trim(), profileText, profileHash: profileHash(profileText) };
}

// ---------- SCAN_WAIT notifications ----------

const SCAN_WAIT_MIN_INTERVAL_MS = 2000;
const scanWaitLastSent = new Map();

// The pacer is shared by all tabs; tell the tab that asked why it is stalled.
function tabWaitNotifier(sender) {
  const tabId = sender && sender.tab && sender.tab.id;
  if (typeof tabId !== 'number') return undefined;
  return (waitMs, reason) => {
    const now = Date.now();
    if (now - (scanWaitLastSent.get(tabId) || 0) < SCAN_WAIT_MIN_INTERVAL_MS) return;
    scanWaitLastSent.set(tabId, now);
    try {
      const p = chrome.tabs.sendMessage(tabId, { type: 'SCAN_WAIT', waitMs: Math.max(0, Math.round(waitMs)), reason });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) { /* tab gone */ }
  };
}

chrome.tabs.onRemoved.addListener((tabId) => scanWaitLastSent.delete(tabId));

// ---------- Verdict cache ----------
// IndexedDB `jobfilter` / `verdicts` holds { key, ts, verdict } records. It
// replaces chrome.storage.local `jfVerdicts`, whose every write was broadcast
// to all tabs through storage.onChanged. An in-memory mirror serves reads;
// writes are batched into one transaction per flush and chained so they never
// land out of order. If IndexedDB can't be opened the cache is memory-only.

const VERDICTS_KEY = 'jfVerdicts';
const VERDICT_DB_NAME = 'jobfilter';
const VERDICT_DB_VERSION = 1;
const VERDICT_STORE = 'verdicts';
const VERDICT_TS_INDEX = 'ts';
const VERDICT_MAX_ENTRIES = 4000;
const VERDICT_FLUSH_DELAY_MS = 300;

let verdictCache = null;
let verdictLoading = null;
let verdictFlushTimer = null;
let verdictWriteChain = Promise.resolve();
const verdictPending = new Map();
let verdictDbPromise = null;
let verdictDbDisabled = false;

function verdictDbUnavailable(e) {
  if (!verdictDbDisabled) {
    console.warn('[JobFilter] IndexedDB unavailable, verdicts kept in memory only:', e?.message || e);
  }
  verdictDbDisabled = true;
  verdictDbPromise = Promise.resolve(null);
}

// Resolves to an open IDBDatabase, or null when IndexedDB is unusable.
function openVerdictDb() {
  if (verdictDbPromise) return verdictDbPromise;
  verdictDbPromise = new Promise((resolve) => {
    let req;
    try {
      if (typeof indexedDB === 'undefined' || !indexedDB) throw new Error('indexedDB is not defined');
      req = indexedDB.open(VERDICT_DB_NAME, VERDICT_DB_VERSION);
    } catch (e) {
      verdictDbUnavailable(e);
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      try {
        const db = req.result;
        const store = db.objectStoreNames.contains(VERDICT_STORE)
          ? req.transaction.objectStore(VERDICT_STORE)
          : db.createObjectStore(VERDICT_STORE, { keyPath: 'key' });
        if (!store.indexNames.contains(VERDICT_TS_INDEX)) store.createIndex(VERDICT_TS_INDEX, 'ts');
      } catch (e) {
        try { req.transaction.abort(); } catch (_) { /* onerror reports it */ }
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Reopen on next use if the browser closes the connection or a newer
      // version wants to upgrade.
      db.onversionchange = () => {
        try { db.close(); } catch (_) { /* already closed */ }
        if (!verdictDbDisabled) verdictDbPromise = null;
      };
      db.onclose = () => { if (!verdictDbDisabled) verdictDbPromise = null; };
      resolve(db);
    };
    req.onerror = () => {
      verdictDbUnavailable(req.error);
      resolve(null);
    };
    req.onblocked = () => { /* an old connection is closing; onsuccess follows */ };
  });
  return verdictDbPromise;
}

// Runs fn(store) in one transaction; resolves with fn's result on commit.
function verdictTx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    let tx;
    let result;
    try {
      tx = db.transaction(VERDICT_STORE, mode);
      result = fn(tx.objectStore(VERDICT_STORE));
    } catch (e) {
      reject(e);
      return;
    }
    tx.oncomplete = () => resolve(result && typeof result === 'object' && 'value' in result ? result.value : result);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

function readAllVerdicts(db) {
  return verdictTx(db, 'readonly', (store) => {
    const out = { value: {} };
    const req = store.getAll();
    req.onsuccess = () => {
      for (const rec of req.result || []) {
        if (rec && typeof rec.key === 'string' && rec.verdict && typeof rec.verdict === 'object') {
          out.value[rec.key] = rec.verdict;
        }
      }
    };
    return out;
  });
}

function verdictRecord(key, verdict) {
  return { key, ts: Number(verdict && verdict.ts) || 0, verdict };
}

// Deletes the oldest records by ts beyond the cap, inside the given transaction.
function pruneVerdictStore(store) {
  const countReq = store.count();
  countReq.onsuccess = () => {
    let excess = countReq.result - VERDICT_MAX_ENTRIES;
    if (excess <= 0) return;
    const cur = store.index(VERDICT_TS_INDEX).openCursor();
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c || excess <= 0) return;
      c.delete();
      excess--;
      c.continue();
    };
  };
}

function readLegacyVerdicts() {
  return getStorage([VERDICTS_KEY]).then((items) => {
    const stored = items[VERDICTS_KEY];
    return (stored && typeof stored === 'object' && !Array.isArray(stored)) ? stored : null;
  }).catch(() => null);
}

// One-time move of the old chrome.storage.local map into IndexedDB. The
// legacy key is removed only after the records are committed.
async function migrateLegacyVerdicts(db, map) {
  const legacy = await readLegacyVerdicts();
  if (!legacy) return;
  const moved = [];
  for (const [k, v] of Object.entries(legacy)) {
    if (!v || typeof v !== 'object' || typeof v.decision !== 'string') continue;
    const have = map[k];
    if (have && (Number(have.ts) || 0) >= (Number(v.ts) || 0)) continue;
    moved.push([k, v]);
  }
  try {
    if (moved.length) {
      await verdictTx(db, 'readwrite', (store) => {
        for (const [k, v] of moved) store.put(verdictRecord(k, v));
        pruneVerdictStore(store);
      });
      for (const [k, v] of moved) map[k] = v;
    }
    await chrome.storage.local.remove(VERDICTS_KEY);
  } catch (e) {
    console.warn('[JobFilter] migrating verdicts failed:', e?.message || e);
  }
}

async function readVerdictsFromStore() {
  const db = await openVerdictDb();
  if (!db) {
    // Memory-only: still serve anything left in the legacy key.
    const legacy = await readLegacyVerdicts();
    return legacy ? { ...legacy } : {};
  }
  let map = {};
  try {
    map = await readAllVerdicts(db);
  } catch (e) {
    console.warn('[JobFilter] reading verdicts failed:', e?.message || e);
    return {};
  }
  await migrateLegacyVerdicts(db, map);
  return map;
}

function loadVerdicts() {
  if (verdictCache) return Promise.resolve(verdictCache);
  if (!verdictLoading) {
    verdictLoading = readVerdictsFromStore()
      .catch(() => ({}))
      .then((map) => {
        if (!verdictCache) verdictCache = pruneVerdicts(map);
        verdictLoading = null;
        return verdictCache;
      });
  }
  return verdictLoading;
}

function isVerdictCurrent(v, hash) {
  return Boolean(v) && typeof v === 'object' && typeof v.decision === 'string' &&
    v.profileHash === hash && v.rulesVersion === RULES_VERSION;
}

function pruneVerdicts(map) {
  const keys = Object.keys(map);
  if (keys.length <= VERDICT_MAX_ENTRIES) return map;
  keys.sort((a, b) => (Number(map[b] && map[b].ts) || 0) - (Number(map[a] && map[a].ts) || 0));
  const kept = {};
  for (const k of keys.slice(0, VERDICT_MAX_ENTRIES)) kept[k] = map[k];
  return kept;
}

async function flushVerdicts() {
  if (!verdictPending.size) return;
  const batch = [...verdictPending.entries()];
  verdictPending.clear();
  if (verdictCache) verdictCache = pruneVerdicts(verdictCache);
  const db = await openVerdictDb();
  if (!db) return;
  await verdictTx(db, 'readwrite', (store) => {
    for (const [k, v] of batch) store.put(verdictRecord(k, v));
    pruneVerdictStore(store);
  });
}

function scheduleVerdictFlush() {
  if (verdictFlushTimer) clearTimeout(verdictFlushTimer);
  verdictFlushTimer = setTimeout(() => {
    verdictFlushTimer = null;
    verdictWriteChain = verdictWriteChain
      .then(flushVerdicts)
      .catch((e) => console.warn('[JobFilter] saving verdicts failed:', e?.message || e));
  }, VERDICT_FLUSH_DELAY_MS);
}

async function putVerdict(key, verdict) {
  const map = await loadVerdicts();
  map[key] = verdict;
  verdictPending.set(key, verdict);
  scheduleVerdictFlush();
}

async function getCurrentVerdict(key, hash) {
  const map = await loadVerdicts();
  const v = map[key];
  return isVerdictCurrent(v, hash) ? v : null;
}

function toVerdict(result, hash) {
  return {
    decision: result.decision,
    reason: String(result.reason || '').slice(0, 90),
    rule: result.rule ?? null,
    lane: result.lane ?? null,
    confidence: Number(result.confidence) || 0,
    scores: result.scores || {},
    ts: Date.now(),
    profileHash: hash,
    rulesVersion: RULES_VERSION
  };
}

function failure(error, { fatal = false, permanent = false } = {}) {
  return { success: false, error, fatal, permanent };
}

function decisionFailure(e) {
  const resp = failure((e && e.message) || String(e), {
    fatal: Boolean(e && e.fatal),
    permanent: Boolean(e && e.permanent)
  });
  if (e && e.cancelled) resp.cancelled = true;
  return resp;
}

// ---------- SCREEN_JD ----------

// Concurrent requests for the same job (two tabs, double click) share one call.
const screenInflight = new Map();
const SCREEN_DEADLINE_DEFAULT_MS = 140000;
const SCREEN_DEADLINE_MAX_MS = 600000;

function screenDeadlineMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return SCREEN_DEADLINE_DEFAULT_MS;
  return Math.min(SCREEN_DEADLINE_MAX_MS, Math.max(1000, n));
}

async function handleScreenJd(msg, sender) {
  const key = typeof msg.key === 'string' ? msg.key.trim() : '';
  if (!key || key.length > 512) return failure('Missing job key');
  const title = typeof msg.title === 'string' ? msg.title.slice(0, 300) : '';
  const text = typeof msg.text === 'string' ? msg.text : '';
  // force re-screens from scratch: it skips both the cache and the title filter.
  const force = Boolean(msg.force);
  const probe = Boolean(msg.probe);
  const scanId = typeof msg.scanId === 'string' && msg.scanId ? msg.scanId.slice(0, 128) : null;

  const ctx = await getScreeningContext();
  if (!force) {
    const cached = await getCurrentVerdict(key, ctx.profileHash);
    if (cached) return { success: true, verdict: cached, cached: true };

    // Cache and title filter come first: neither needs the description.
    const pre = prefilterTitle(title);
    if (pre) {
      const verdict = toVerdict(pre, ctx.profileHash);
      await putVerdict(key, verdict);
      return { success: true, verdict, cached: false };
    }
  }
  // A probe only asks "is this already decided?"; it never spends an API call.
  if (probe) return { success: true, verdict: null, cached: false };

  if (text.trim().length < SCREEN_MIN_JD_CHARS) return failure(NO_JD_MESSAGE, { permanent: true });
  if (!ctx.apiKey) return failure(NO_API_KEY_MESSAGE, { fatal: true });

  const flightKey = `${key}|${ctx.profileHash}`;
  if (!force && screenInflight.has(flightKey)) return screenInflight.get(flightKey);

  const run = (async () => {
    try {
      const data = await geminiDecide(ctx.apiKey, {
        input: buildDecisionInput(ctx.profileText, condenseForScreen(text, SCREEN_CONDENSE_CHARS), SCREEN_JD_MAX_CHARS),
        questions: SCREEN_QUESTIONS
      }, { onWait: tabWaitNotifier(sender), deadlineMs: screenDeadlineMs(msg.deadlineMs), scanId });
      const verdict = toVerdict(interpretAnswers(data.answers), ctx.profileHash);
      await putVerdict(key, verdict);
      // Real input tokens billed for this job, for the overlay's summary.
      const tokens = decisionUsageTokens(data && data.usage);
      return { success: true, verdict, cached: false, tokens };
    } catch (e) {
      return decisionFailure(e);
    }
  })();
  screenInflight.set(flightKey, run);
  try {
    return await run;
  } finally {
    if (screenInflight.get(flightKey) === run) screenInflight.delete(flightKey);
  }
}

async function handleGetVerdicts(msg) {
  const keys = Array.isArray(msg.keys) ? msg.keys.filter((k) => typeof k === 'string').slice(0, 5000) : [];
  const { profileHash: hash } = await getScreeningContext();
  const map = await loadVerdicts();
  const verdicts = {};
  for (const k of keys) {
    if (isVerdictCurrent(map[k], hash)) verdicts[k] = map[k];
  }
  return { success: true, verdicts };
}

async function handleClearVerdicts() {
  const map = await loadVerdicts();
  const cleared = Object.keys(map).length;
  if (verdictFlushTimer) {
    clearTimeout(verdictFlushTimer);
    verdictFlushTimer = null;
  }
  verdictPending.clear();
  verdictCache = {};
  const warn = (e) => console.warn('[JobFilter] clearing verdicts failed:', e?.message || e);
  // Chained after any in-progress flush so a late write can't resurrect entries.
  verdictWriteChain = verdictWriteChain
    .then(async () => {
      const db = await openVerdictDb();
      if (db) await verdictTx(db, 'readwrite', (store) => { store.clear(); });
    })
    .catch(warn)
    .then(() => chrome.storage.local.remove(VERDICTS_KEY))
    .catch(warn)
    // The timestamp lets open tabs drop their in-memory marks live.
    .then(() => chrome.storage.local.set({ jfVerdictsClearedAt: Date.now() }))
    .catch(warn);
  await verdictWriteChain;
  return { success: true, cleared };
}

function handleCancelScan(msg) {
  const scanId = typeof msg.scanId === 'string' ? msg.scanId.slice(0, 128) : '';
  return { success: true, cancelled: scanId ? decisionPacer.cancelScan(scanId) : 0 };
}

// Counts every stored verdict, matching what CLEAR_VERDICTS would remove.
async function handleVerdictStats() {
  const map = await loadVerdicts();
  const { profileHash: hash } = await getScreeningContext();
  const keys = Object.keys(map);
  const current = keys.reduce((n, k) => n + (isVerdictCurrent(map[k], hash) ? 1 : 0), 0);
  return { success: true, count: keys.length, current };
}

// ---------- FETCH_REMOTE ----------
// Site adapters fetch cross-origin JSON/HTML through here because the worker
// holds the host permissions. Keep the allowlist in step with manifest.json.

// Exact hostnames only; no subdomains.
const REMOTE_HOSTS = [
  'simplify.jobs',
  'boards-api.greenhouse.io',
  'boards-api.eu.greenhouse.io',
  'api.lever.co',
  'api.eu.lever.co',
  'api.ashbyhq.com'
];
const REMOTE_TIMEOUT_DEFAULT_MS = 15000;
const REMOTE_TIMEOUT_MAX_MS = 30000;
const REMOTE_MAX_BYTES = 3 * 1024 * 1024;

function isAllowedRemote(u) {
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const host = u.hostname.toLowerCase();
  return REMOTE_HOSTS.includes(host);
}

async function readCappedText(res, maxBytes) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('Response too large');
  if (!res.body || typeof res.body.getReader !== 'function') {
    const t = await res.text();
    if (t.length > maxBytes) throw new Error('Response too large');
    return t;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      reader.cancel().catch(() => {});
      throw new Error('Response too large');
    }
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

const REMOTE_MAX_REDIRECTS = 3;

function remoteRedirectTarget(res, base) {
  if (!res || res.status < 300 || res.status > 399) return null;
  const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
  if (!loc) return null;
  try { return new URL(loc, base); } catch (_) { return undefined; }
}

function releaseBody(res) {
  try { res.body?.cancel?.().catch(() => {}); } catch (_) { /* nothing to release */ }
}

async function handleFetchRemote(msg) {
  let u;
  try {
    u = new URL(String(msg.url || ''));
  } catch (_) {
    return { success: false, error: 'Invalid URL' };
  }
  if (!isAllowedRemote(u)) return { success: false, error: `Host not allowed: ${u.protocol}//${u.hostname}` };
  const requested = Number(msg.timeoutMs);
  const timeoutMs = Math.min(
    REMOTE_TIMEOUT_MAX_MS,
    Math.max(1000, Number.isFinite(requested) && requested > 0 ? requested : REMOTE_TIMEOUT_DEFAULT_MS)
  );
  const timedOutMsg = `Timed out after ${timeoutMs / 1000}s`;
  const isTimeout = (e) => Boolean(e) && (e.name === 'TimeoutError' || e.name === 'AbortError');
  // One timeout covers every hop.
  const signal = AbortSignal.timeout(timeoutMs);
  const init = {
    method: 'GET',
    credentials: 'omit',
    headers: { Accept: 'application/json, text/html;q=0.9, */*;q=0.8' },
    signal
  };
  let res;
  let current = u;
  for (let hop = 0; ; hop++) {
    try {
      // Redirects are followed by hand so each target is checked before it is requested.
      res = await fetch(current.href, { ...init, redirect: 'manual' });
    } catch (e) {
      return { success: false, error: isTimeout(e) ? timedOutMsg : `Fetch failed: ${e?.message || e}` };
    }
    if (res.type === 'opaqueredirect') {
      // Browsers hide Location on manual redirects, so the target can't be
      // checked up front; follow it and check where it ended instead.
      try {
        res = await fetch(current.href, { ...init, redirect: 'follow' });
      } catch (e) {
        return { success: false, error: isTimeout(e) ? timedOutMsg : `Fetch failed: ${e?.message || e}` };
      }
      let finalUrl = null;
      try { finalUrl = res.url ? new URL(res.url) : null; } catch (_) { /* keep the original check */ }
      if (finalUrl && !isAllowedRemote(finalUrl)) {
        releaseBody(res);
        return { success: false, status: res.status, error: 'Redirected to a host that is not allowed' };
      }
      break;
    }
    const next = remoteRedirectTarget(res, current);
    if (next === null) break;
    releaseBody(res);
    if (next === undefined) return { success: false, status: res.status, error: 'Invalid redirect location' };
    if (!isAllowedRemote(next)) {
      return { success: false, status: res.status, error: 'Redirected to a host that is not allowed' };
    }
    if (hop >= REMOTE_MAX_REDIRECTS) {
      return { success: false, status: res.status, error: 'Too many redirects' };
    }
    current = next;
  }
  if (!res.ok) {
    releaseBody(res);
    return { success: false, status: res.status, error: `HTTP ${res.status} from ${current.hostname}` };
  }
  try {
    const text = await readCappedText(res, REMOTE_MAX_BYTES);
    return { success: true, status: res.status, text };
  } catch (e) {
    return { success: false, status: res.status, error: isTimeout(e) ? timedOutMsg : (e?.message || String(e)) };
  }
}

// ---------- CHECK_JD (single page, not cached) ----------

// "Check this JD" asks the generative model (Flash-Lite by default) for one
// verdict, with a prompt generated from the same rules as the list scan
// (screen.js buildCheckJdSystem). It does not go through the Decisions pacer.
const CHECK_JD_DECISIONS = ['Apply', 'Skip', 'Unsure'];
const CHECK_JD_REASON_MAX_CHARS = 300;

async function handleCheckJd(payload) {
  const ctx = await getScreeningContext();
  if (!ctx.apiKey) return { success: false, error: NO_API_KEY_MESSAGE, fatal: true };
  const { geminiModel } = await getStorage(['geminiModel']);
  const model = (geminiModel || '').trim() || GEMINI_MODEL_DEFAULT;
  const jdText = await resolveJdText(payload, CHECK_JD_MAX_CHARS);
  if (jdText.trim().length < SCREEN_MIN_JD_CHARS) return { success: false, error: NO_JD_MESSAGE };
  const condensed = condenseForScreen(jdText, CHECK_JD_CONDENSE_CHARS);
  try {
    const parsed = await geminiJson(ctx.apiKey, model, {
      system: buildCheckJdSystem(ctx.profileText),
      text: `JOB POSTING\n${condensed}`,
      schema: CHECK_JD_SCHEMA,
      maxOutputTokens: 256
    });
    const decision = CHECK_JD_DECISIONS.includes(parsed?.decision) ? parsed.decision : 'Unsure';
    const reason = String(parsed?.reason || '').replace(/\s+/g, ' ').trim().slice(0, CHECK_JD_REASON_MAX_CHARS) ||
      (decision === 'Unsure' ? 'Check the posting by hand' : '');
    return { success: true, decision, reason };
  } catch (e) {
    return { success: false, error: e?.message || String(e) };
  }
}

async function handleLogJob(payload) {
  const { geminiApiKey, geminiModel, sheetId, sheetTableNameIntern, sheetTableNameFullTime } = await getStorage([
    'geminiApiKey', 'geminiModel', 'sheetId', 'sheetTableNameIntern', 'sheetTableNameFullTime'
  ]);
  if (!geminiApiKey) {
    return { success: false, error: 'Set your API key in Options (right-click extension icon → Options)' };
  }
  if (!sheetId) {
    return { success: false, error: 'Set your Sheet ID in Options first' };
  }
  const model = (geminiModel || '').trim() || GEMINI_MODEL_DEFAULT;
  // Route to the intern or full-time table based on which Log button was clicked.
  const isFullTime = payload.role === 'fulltime';
  const tableName = ((isFullTime ? sheetTableNameFullTime : sheetTableNameIntern) || '').trim();

  // Run Gemini extraction concurrently with Sheets context setup (auth → metadata → range).
  // Both legs are independent; the final values:append needs results from both, so we
  // gate on Promise.all. resolveJdText may fetch the Greenhouse API first, but the
  // Sheets leg doesn't depend on the JD text so it still starts in parallel.
  const geminiPromise = resolveJdText(payload, 8000)
    .then((pageText) => geminiJson(geminiApiKey, model, {
      system: LOG_JOB_SYSTEM, text: pageText, schema: LOG_JOB_SCHEMA
    }))
    .catch((e) => { throw new Error(`Job extraction failed: ${e.message || e}`); });

  const sheetsContextPromise = (async () => {
    let token;
    try {
      token = await getAuthToken(true);
    } catch (e) {
      throw new Error(`Google sign-in failed: ${e.message || e}`);
    }
    let range = 'A:F';
    if (tableName) {
      let meta;
      try {
        meta = await fetchSpreadsheetMeta(token, sheetId);
      } catch (e) {
        throw new Error(`Could not read spreadsheet metadata: ${e.message || e}`);
      }
      const lookup = findTableRange(meta, tableName);
      if (!lookup.range) {
        const list = lookup.tablesSeen.length
          ? ` Found tables: ${lookup.tablesSeen.join(', ')}.`
          : ' This spreadsheet has no named Tables. (Sheets → select your table → click the table icon to name it.)';
        throw new Error(`Table "${tableName}" not found.${list}`);
      }
      range = lookup.range;
    }
    return { token, range };
  })();

  let extracted;
  let sheetsContext;
  try {
    [extracted, sheetsContext] = await Promise.all([geminiPromise, sheetsContextPromise]);
  } catch (e) {
    return { success: false, error: e.message || String(e) };
  }
  const { token, range } = sheetsContext;

  const company = String(extracted.company || '').trim();
  const title = String(extracted.title || '').trim();
  const notes = String(extracted.notes || '').trim();
  const date = todayMMDDYYYY();
  const url = payload.url || '';

  const sheetUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
  const res = await fetch(sheetUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ values: [[company, title, date, 'Applied', url, notes]] })
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    let msg = `Sheets API error ${res.status}`;
    try {
      const j = JSON.parse(errBody);
      if (j?.error?.message) msg = j.error.message;
    } catch (_) {
      if (errBody) msg += `: ${errBody.slice(0, 300)}`;
    }
    return { success: false, error: msg };
  }
  let updatedRange = '';
  try {
    const j = await res.json();
    updatedRange = j?.updates?.updatedRange || '';
  } catch (_) { /* response body parse failure is non-fatal */ }
  return { success: true, company, title, date, notes, updatedRange, requestedRange: range };
}

// Must match manifest.json content_scripts.js exactly, in the same order:
// condense.js comes first (adapters use globalThis.JFCondense), then the site
// adapters register into sites/registry.js and content.js reads them.
const CONTENT_SCRIPT_FILES = [
  'condense.js',
  'sites/registry.js',
  'sites/github.js',
  'sites/nuworks.js',
  'sites/linkedin.js',
  'sites/jobright.js',
  'sites/handshake.js',
  'content.js'
];

// Toolbar click toggles the overlay on the active tab.
//
// Unified design: ALWAYS ensure the content scripts + CSS are present, THEN
// send exactly one TOGGLE. We do not branch on "did a ping fail in the right way".
//
// Why this is robust:
//   - On most pages the content scripts already auto-injected (manifest matches
//     <all_urls>). Re-running them via executeScript is harmless: the registry
//     and adapters re-register by id, and content.js guards on
//     window.__jfOverlayInjected, so no duplicate overlay or listeners.
//   - On heavy pages (e.g. job-boards.greenhouse.io/embed/job_app) the page can
//     stay main-thread-busy long enough that Chrome never fires document_idle,
//     so the declarative content scripts never auto-inject. injectImmediately
//     bypasses that idle wait and forces injection now.
//   - Because we send TOGGLE exactly once (never twice), the previous
//     double-toggle bug — where the overlay flashed open then closed in one
//     click — cannot occur.
//
// executeScript on the active tab is authorized by the activeTab permission,
// which is granted on action-icon click, so no broad host_permissions entry is
// required. Restricted pages (chrome://, the Web Store, view-source:) reject
// injection; we log and bail.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;

  let injected = true;
  try {
    await chrome.scripting.insertCSS({
      target: { tabId: tab.id },
      files: ['content.css']
    });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: CONTENT_SCRIPT_FILES,
      injectImmediately: true
    });
  } catch (e) {
    // Could be a restricted page, or the script may already be present and the
    // failure is benign. Don't give up — still try to message any existing
    // instance below.
    injected = false;
    console.warn('[JobFilter] inject step failed:', e?.message || e, '| url:', tab.url);
  }

  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE' });
  } catch (e) {
    console.warn(
      '[JobFilter] TOGGLE send failed:', e?.message || e,
      '| injected:', injected, '| url:', tab.url
    );
  }
});

// Older versions suggested gemini-flash-lite-latest in Options; clear it once
// so anyone who saved it moves to the new default instead of the alias.
chrome.runtime.onInstalled.addListener(async () => {
  const { geminiModel } = await getStorage(['geminiModel']);
  if ((geminiModel || '').trim() === 'gemini-flash-lite-latest') {
    await chrome.storage.local.remove('geminiModel');
  }
});

async function handleOpenOptions() {
  try {
    await chrome.runtime.openOptionsPage();
    return { success: true };
  } catch (e) {
    return { success: false, error: e?.message || String(e) };
  }
}

const MESSAGE_HANDLERS = {
  CHECK_JD: handleCheckJd,
  LOG_JOB: handleLogJob,
  SCREEN_JD: handleScreenJd,
  GET_VERDICTS: handleGetVerdicts,
  CLEAR_VERDICTS: handleClearVerdicts,
  VERDICT_STATS: handleVerdictStats,
  CANCEL_SCAN: handleCancelScan,
  FETCH_REMOTE: handleFetchRemote,
  OPEN_OPTIONS: handleOpenOptions
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  const handler = Object.prototype.hasOwnProperty.call(MESSAGE_HANDLERS, msg.type) && MESSAGE_HANDLERS[msg.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then(sendResponse)
    .catch((e) => {
      const resp = { success: false, error: e?.message || String(e) };
      if (msg.type === 'SCREEN_JD') {
        resp.fatal = false;
        resp.permanent = false;
      }
      sendResponse(resp);
    });
  return true;
});
