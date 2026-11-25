// Gemini Decisions API client with a global pacer. Loaded only by the service
// worker, so the pacer is shared by every tab's scan.

const DECISION_MODEL = 'gemini-decision-1';
const DECISION_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const DECISION_TIMEOUT_MS = 25000;

// Free tier is 200 RPM / 50K TPM / 10K RPD per project; stay under each so a
// burst from several tabs never trips Google's own limiter.
const DECISION_WINDOW_MS = 60000;
const DECISION_TOKEN_BUDGET = 47500;
const DECISION_REQUEST_BUDGET = 180;
const DECISION_DAILY_CAP = 9800;
const DECISION_MAX_IN_FLIGHT = 4;

const DECISION_CHARS_PER_TOKEN = 3.2;
const DECISION_TOKEN_MARGIN = 64;
const DECISION_TOKEN_MARGIN_PER_QUESTION = 8;

// Reservations are scaled by a moving average of actual/estimated tokens so a
// low estimate can't let several in-flight requests overshoot the minute cap.
const DECISION_TOKEN_SCALE_MIN = 0.5;
const DECISION_TOKEN_SCALE_MAX = 3;
const DECISION_TOKEN_SCALE_ALPHA = 0.3;

const DECISION_RATE_LIMIT_DELAYS_MS = [8000, 20000, 45000];
const DECISION_TRANSIENT_DELAYS_MS = [1000, 3000];

// An MV3 worker idles out after ~30s without extension API activity.
const DECISION_KEEPALIVE_AFTER_MS = 15000;
const DECISION_KEEPALIVE_EVERY_MS = 20000;

const DECISION_DAILY_KEY = 'jfDecisionDaily';
const DECISION_WINDOW_KEY = 'jfDecisionWindow';
const DECISION_DAILY_MESSAGE = 'Daily Gemini Decision limit reached; resets at midnight Pacific';
const DECISION_TOO_LONG_MESSAGE = 'Profile or description too long for the per-minute token limit';
const DECISION_WAIT_TIMEOUT_MESSAGE = 'Timed out waiting for the rate limit';
const DECISION_CANCELLED_MESSAGE = 'Scan cancelled';

class DecisionError extends Error {
  constructor(message, {
    status = 0, retryable = false, fatal = false, rateLimited = false,
    permanent = false, daily = false, cancelled = false, timedOut = false
  } = {}) {
    super(message);
    this.name = 'DecisionError';
    this.status = status;
    this.retryable = retryable;
    this.fatal = fatal;
    this.rateLimited = rateLimited;
    // Retrying the same job can't help (blocked content, unreadable input).
    this.permanent = permanent;
    // The project's daily quota is used up; persisted until the Pacific day rolls.
    this.daily = daily;
    this.cancelled = cancelled;
    this.timedOut = timedOut;
  }
}

// The daily quota resets at midnight US Pacific, so the counter is keyed by
// the Pacific calendar date (YYYY-MM-DD).
function pacificDateKey(ms) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date(ms));
  } catch (_) {
    // Fixed UTC-8 fallback; off by an hour during DST, which is harmless here.
    return new Date(ms - 8 * 3600 * 1000).toISOString().slice(0, 10);
  }
}

// Quota is per project, so the daily counter belongs to one API key. Only a
// short FNV-1a digest is stored, never the key itself.
function decisionKeyHash(apiKey) {
  const s = `jf-key:${String(apiKey || '')}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function decisionInputChars(input) {
  if (typeof input === 'string') return input.length;
  if (Array.isArray(input)) {
    return input.reduce((n, part) => n + String((part && part.text) || '').length, 0);
  }
  return 0;
}

// Upper-bound guess so the reservation rarely undershoots; it is reconciled
// with the real usage once the response arrives.
function estimateDecisionTokens(input, questions) {
  let chars = decisionInputChars(input);
  let count = 0;
  for (const [key, q] of Object.entries(questions || {})) {
    count++;
    chars += key.length + String((q && q.instructions) || '').length;
    const c = q && q.criteria;
    if (Array.isArray(c)) {
      for (const level of c) chars += String(level).length;
    } else if (c && typeof c === 'object') {
      for (const [id, desc] of Object.entries(c)) chars += id.length + String(desc).length;
    }
  }
  return Math.ceil(chars / DECISION_CHARS_PER_TOKEN) + DECISION_TOKEN_MARGIN + DECISION_TOKEN_MARGIN_PER_QUESTION * count;
}

function decisionUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const raw = usage.total_tokens ?? usage.totalTokens ?? usage.total_input_tokens ?? usage.totalInputTokens;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function clampTokenScale(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 1;
  return Math.min(DECISION_TOKEN_SCALE_MAX, Math.max(DECISION_TOKEN_SCALE_MIN, v));
}

function decisionKeepAlive() {
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getPlatformInfo) {
      chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError);
    }
  } catch (_) { /* best effort */ }
}

function decisionStorageAreas() {
  try {
    if (typeof chrome === 'undefined' || !chrome.storage) return {};
    return { local: chrome.storage.local || null, session: chrome.storage.session || null };
  } catch (_) {
    return {};
  }
}

function emptyDaily(date = '', keyHash = '') {
  return { date, keyHash, count: 0, exhausted: false };
}

// Rolling 60s windows for requests and tokens, an in-flight cap, and a daily
// counter. The check-and-reserve in acquire() runs without an await in
// between, so concurrent callers can't both take the last slot.
class DecisionPacer {
  constructor(opts = {}) {
    this.tokenBudget = opts.tokenBudget ?? DECISION_TOKEN_BUDGET;
    this.requestBudget = opts.requestBudget ?? DECISION_REQUEST_BUDGET;
    this.dailyCap = opts.dailyCap ?? DECISION_DAILY_CAP;
    this.maxInFlight = opts.maxInFlight ?? DECISION_MAX_IN_FLIGHT;
    this.windowMs = opts.windowMs ?? DECISION_WINDOW_MS;
    this.now = opts.now || (() => Date.now());
    this.sleep = opts.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.keepAlive = opts.keepAlive || decisionKeepAlive;
    this.areas = opts.areas || null;
    this.persistDelayMs = opts.persistDelayMs ?? 200;
    this.events = [];
    this.fullUntil = 0;
    this.tokenScale = 1;
    this.daily = emptyDaily();
    this.inFlight = 0;
    this._slotWaiters = [];
    this._waiters = new Set();
    this._seq = 0;
    this._loaded = null;
    this._persistTimer = null;
    this._writeChain = Promise.resolve();
  }

  _storage() {
    return this.areas || decisionStorageAreas();
  }

  _load() {
    if (!this._loaded) {
      this._loaded = (async () => {
        const { local, session } = this._storage();
        try {
          if (session) {
            const got = await session.get(DECISION_WINDOW_KEY);
            const w = got && got[DECISION_WINDOW_KEY];
            if (w && Array.isArray(w.events)) {
              for (const e of w.events) {
                const t = Number(e && e[0]);
                const tokens = Number(e && e[1]);
                if (Number.isFinite(t) && Number.isFinite(tokens)) this.events.push({ id: ++this._seq, t, tokens, raw: 0 });
              }
              this.events.sort((a, b) => a.t - b.t);
            }
            if (w && Number.isFinite(Number(w.fullUntil))) this.fullUntil = Math.max(this.fullUntil, Number(w.fullUntil));
            if (w && w.tokenScale != null) this.tokenScale = clampTokenScale(w.tokenScale);
          }
        } catch (_) { /* start with empty windows */ }
        try {
          if (local) {
            const got = await local.get(DECISION_DAILY_KEY);
            const d = got && got[DECISION_DAILY_KEY];
            if (d && typeof d.date === 'string' && Number.isFinite(Number(d.count))) {
              this.daily = {
                date: d.date,
                keyHash: typeof d.keyHash === 'string' ? d.keyHash : '',
                count: Number(d.count),
                exhausted: d.exhausted === true
              };
            }
          }
        } catch (_) { /* start the day at zero */ }
      })();
    }
    return this._loaded;
  }

  _prune(now) {
    while (this.events.length && now - this.events[0].t >= this.windowMs) this.events.shift();
  }

  // A new Pacific day or a different API key starts a fresh counter.
  _rollDaily(now, keyHash = this.daily.keyHash) {
    const date = pacificDateKey(now);
    if (this.daily.date !== date || this.daily.keyHash !== keyHash) this.daily = emptyDaily(date, keyHash);
  }

  tokensUsed() {
    return this.events.reduce((n, e) => n + e.tokens, 0);
  }

  // Tokens to reserve for a request whose raw estimate is `estimate`.
  reservationFor(estimate) {
    return Math.max(0, Math.ceil(Number(estimate || 0) * this.tokenScale));
  }

  // How long until a request of `tokens` fits, or null if it fits now.
  _computeWait(tokens, now) {
    if (this.fullUntil > now) return { ms: this.fullUntil - now, reason: 'rate_limited' };
    if (this.events.length >= this.requestBudget) {
      return { ms: Math.max(1, this.events[0].t + this.windowMs - now), reason: 'requests' };
    }
    const used = this.tokensUsed();
    if (used + tokens > this.tokenBudget) {
      let freed = 0;
      for (const e of this.events) {
        freed += e.tokens;
        if (used - freed + tokens <= this.tokenBudget) {
          return { ms: Math.max(1, e.t + this.windowMs - now), reason: 'tokens' };
        }
      }
    }
    return null;
  }

  // Sleep that cancelScan() can cut short.
  async _sleepFor(waiter, ms) {
    await Promise.race([
      this.sleep(ms),
      new Promise((resolve) => { waiter.wake = resolve; })
    ]);
    waiter.wake = null;
  }

  // Resolves 'slot' on a release, 'timeout' at the deadline, 'cancel' on cancelScan().
  _waitForSlot(waiter, remainingMs) {
    return new Promise((resolve) => {
      let timer = null;
      let settled = false;
      const finish = (why) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const i = this._slotWaiters.indexOf(onSlot);
        if (i >= 0) this._slotWaiters.splice(i, 1);
        waiter.wake = null;
        resolve(why);
      };
      const onSlot = () => finish('slot');
      this._slotWaiters.push(onSlot);
      waiter.wake = () => finish('cancel');
      if (Number.isFinite(remainingMs)) timer = setTimeout(() => finish('timeout'), Math.max(0, remainingMs));
    });
  }

  // opts.deadline is an absolute time on this.now()'s clock; opts.scanId lets
  // cancelScan() drop this request while it is still waiting here.
  async acquire(estimate, { onWait, keyHash = '', deadline = Infinity, scanId = null } = {}) {
    const waiter = { scanId: scanId == null ? null : String(scanId), cancelled: false, wake: null };
    this._waiters.add(waiter);
    try {
      await this._load();
      for (;;) {
        if (waiter.cancelled) throw new DecisionError(DECISION_CANCELLED_MESSAGE, { cancelled: true });
        const now = this.now();
        this._prune(now);
        this._rollDaily(now, keyHash);
        if (this.daily.exhausted || this.daily.count >= this.dailyCap) {
          throw new DecisionError(DECISION_DAILY_MESSAGE, { status: 429, fatal: true, rateLimited: true, daily: true });
        }
        const tokens = this.reservationFor(estimate);
        if (tokens > this.tokenBudget) throw new DecisionError(DECISION_TOO_LONG_MESSAGE, { fatal: true });
        if (now >= deadline) throw new DecisionError(DECISION_WAIT_TIMEOUT_MESSAGE, { timedOut: true });
        if (this.inFlight >= this.maxInFlight) {
          const why = await this._waitForSlot(waiter, deadline - now);
          if (why === 'timeout') throw new DecisionError(DECISION_WAIT_TIMEOUT_MESSAGE, { timedOut: true });
          continue;
        }
        const wait = this._computeWait(tokens, now);
        if (wait) {
          if (onWait) {
            try { onWait(wait.ms, wait.reason); } catch (_) { /* UI callback must not break pacing */ }
          }
          // Sleep in slices so long waits re-check the window and keep the worker alive.
          if (wait.ms > DECISION_KEEPALIVE_AFTER_MS) this.keepAlive();
          await this._sleepFor(waiter, Math.max(1, Math.min(wait.ms, DECISION_KEEPALIVE_EVERY_MS, deadline - now)));
          continue;
        }
        const ev = { id: ++this._seq, t: now, tokens, raw: Math.max(0, Number(estimate) || 0) };
        this.events.push(ev);
        this.inFlight++;
        this.daily.count++;
        this._schedulePersist();
        return ev.id;
      }
    } finally {
      this._waiters.delete(waiter);
    }
  }

  // Rejects this scan's requests that are still waiting; in-flight ones finish.
  cancelScan(scanId) {
    if (scanId == null) return 0;
    const id = String(scanId);
    let n = 0;
    for (const w of this._waiters) {
      if (w.scanId !== id || w.cancelled) continue;
      w.cancelled = true;
      n++;
      if (w.wake) w.wake();
    }
    return n;
  }

  _updateScale(ratio) {
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    const r = clampTokenScale(ratio);
    this.tokenScale = clampTokenScale(this.tokenScale + DECISION_TOKEN_SCALE_ALPHA * (r - this.tokenScale));
  }

  // Frees the in-flight slot and replaces the reservation with the real count.
  release(ticket, actualTokens) {
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (actualTokens != null && Number.isFinite(actualTokens) && actualTokens >= 0) {
      const ev = this.events.find((e) => e.id === ticket);
      if (ev) {
        if (ev.raw > 0) this._updateScale(actualTokens / ev.raw);
        ev.tokens = actualTokens;
      }
    }
    this._schedulePersist();
    const waiters = this._slotWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  // After a 429 the minute window is treated as full until the backoff ends.
  penalize(ms) {
    this.fullUntil = Math.max(this.fullUntil, this.now() + ms);
    this._schedulePersist();
  }

  markDailyExhausted(keyHash) {
    this._rollDaily(this.now(), keyHash == null ? this.daily.keyHash : keyHash);
    this.daily.exhausted = true;
    this._schedulePersist();
  }

  snapshot() {
    const now = this.now();
    this._prune(now);
    return {
      requests: this.events.length,
      tokens: this.tokensUsed(),
      inFlight: this.inFlight,
      waiting: this._waiters.size,
      tokenScale: this.tokenScale,
      dailyDate: this.daily.date,
      dailyKeyHash: this.daily.keyHash,
      dailyCount: this.daily.count,
      dailyExhausted: this.daily.exhausted,
      fullUntil: this.fullUntil
    };
  }

  _schedulePersist() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.flush();
    }, this.persistDelayMs);
  }

  // Writes are chained so an older snapshot never lands after a newer one.
  flush() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    const { local, session } = this._storage();
    const windowState = {
      events: this.events.map((e) => [e.t, e.tokens]),
      fullUntil: this.fullUntil,
      tokenScale: this.tokenScale
    };
    const daily = { ...this.daily };
    this._writeChain = this._writeChain.then(async () => {
      try { if (session) await session.set({ [DECISION_WINDOW_KEY]: windowState }); } catch (_) { /* in-memory still works */ }
      try { if (local && daily.date) await local.set({ [DECISION_DAILY_KEY]: daily }); } catch (_) { /* in-memory still works */ }
    });
    return this._writeChain;
  }
}

// "limit: 0" means the project has no quota at all for this model (typically
// not offered on the free tier), which is not the same as using up the day.
const DECISION_NO_QUOTA_RE = /\blimit:\s*0(?![\d.])|not (?:available|supported|enabled)[^.]{0,60}free[ _-]?tier|free[ _-]?tier[^.]{0,60}not (?:available|supported|enabled)/i;

function classifyDecisionError(status, text) {
  let detail = '';
  let code = '';
  try {
    const j = JSON.parse(text || '');
    detail = (j && j.error && j.error.message) || '';
    code = (j && j.error && j.error.status) || '';
  } catch (_) {
    detail = String(text || '').slice(0, 300);
  }
  const all = `${code} ${detail} ${text || ''}`;
  const short = String(detail).replace(/\s+/g, ' ').trim().slice(0, 200);
  const suffix = short ? `: ${short}` : '';

  if (status === 429) {
    if (DECISION_NO_QUOTA_RE.test(all)) {
      return new DecisionError(
        `${DECISION_MODEL} has no quota for this API key (limit 0; not available on its free tier). Enable billing or use another key.`,
        { status, fatal: true }
      );
    }
    if (/per[ _-]?day|daily/i.test(all)) {
      return new DecisionError(DECISION_DAILY_MESSAGE, { status, fatal: true, rateLimited: true, daily: true });
    }
    return new DecisionError('Gemini Decision rate limit hit', { status, retryable: true, rateLimited: true });
  }
  const badKey = /api[ _-]?key[ _-]?not[ _-]?valid|api_key_invalid|invalid api key|api[ _-]?key[ _-]?expired|api_key_expired/i.test(all);
  if (status === 401 || ((status === 400 || status === 403) && badKey)) {
    return new DecisionError('Invalid Gemini API key. Check it in Options.', { status, fatal: true });
  }
  if (status === 403) {
    return new DecisionError(
      `Gemini Decision permission denied${suffix}. Check that your API key's project can use ${DECISION_MODEL}.`,
      { status, fatal: true }
    );
  }
  if (status === 404) {
    return new DecisionError(
      `Model ${DECISION_MODEL} was not found or is not available to this API key${suffix}`,
      { status, fatal: true }
    );
  }
  if (status === 400) {
    if (/safety|blocked|block_reason|prohibited/i.test(all)) {
      return new DecisionError('Gemini blocked this job description (safety filter)', { status, permanent: true });
    }
    // e.g. "User location is not supported" or free tier unavailable: every request will fail.
    if (/FAILED_PRECONDITION/.test(all)) {
      return new DecisionError(`Gemini Decision is not available for this API key${suffix}`, { status, fatal: true });
    }
    // A malformed request shape is our bug and repeats on every job.
    if (/INVALID_ARGUMENT/.test(all) && /question|model|criteri|schema|field/i.test(detail)) {
      return new DecisionError(`Gemini Decision rejected the request format${suffix}`, { status, fatal: true });
    }
    return new DecisionError(`Gemini Decision rejected the request${suffix}`, { status });
  }
  if (status >= 500) {
    return new DecisionError(`Gemini Decision server error ${status}`, { status, retryable: true });
  }
  return new DecisionError(`Gemini Decision error ${status}${suffix}`, { status });
}

function buildDecisionBody(input, questions) {
  return { model: DECISION_MODEL, input, questions };
}

async function postDecision(apiKey, body, timeoutMs, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  let res;
  try {
    res = await doFetch(DECISION_ENDPOINT, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new DecisionError(`Gemini Decision did not respond within ${Math.round(timeoutMs / 1000)}s`, { retryable: true });
    }
    throw new DecisionError(`Could not reach Gemini Decision: ${(e && e.message) || e}`, { retryable: true });
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) throw classifyDecisionError(res.status, text);
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new DecisionError('Gemini Decision returned an unreadable response', { status: res.status, retryable: true });
  }
}

const decisionPacer = new DecisionPacer();

// One paced Decisions call with retries. Resolves to the raw response
// ({ answers, usage, ... }); throws DecisionError.
// opts.deadlineMs bounds the total time spent waiting in the pacer;
// opts.scanId ties the request to CANCEL_SCAN.
async function geminiDecide(apiKey, { input, questions }, opts = {}) {
  const { onWait, pacer = decisionPacer, timeoutMs = DECISION_TIMEOUT_MS, fetchImpl, deadlineMs, scanId = null } = opts;
  if (!apiKey) {
    throw new DecisionError('Set your Gemini API key in Options (right-click extension icon → Options)', { fatal: true });
  }
  const body = buildDecisionBody(input, questions);
  const estimate = estimateDecisionTokens(input, questions);
  const keyHash = decisionKeyHash(apiKey);
  const deadline = Number.isFinite(deadlineMs) && deadlineMs > 0 ? pacer.now() + deadlineMs : Infinity;
  let rateTries = 0;
  let transientTries = 0;
  for (;;) {
    const ticket = await pacer.acquire(estimate, { onWait, keyHash, deadline, scanId });
    let data;
    try {
      data = await postDecision(apiKey, body, timeoutMs, fetchImpl);
    } catch (e) {
      pacer.release(ticket, null);
      const err = e instanceof DecisionError
        ? e
        : new DecisionError((e && e.message) || String(e), { retryable: true });
      if (err.fatal) {
        if (err.daily) pacer.markDailyExhausted(keyHash);
        throw err;
      }
      if (err.rateLimited) {
        if (rateTries >= DECISION_RATE_LIMIT_DELAYS_MS.length) {
          throw new DecisionError('Gemini Decision is still rate limiting; try again in a minute', { status: 429, rateLimited: true });
        }
        // acquire() then waits out the penalty and reports it through onWait.
        pacer.penalize(DECISION_RATE_LIMIT_DELAYS_MS[rateTries++]);
        continue;
      }
      if (err.retryable && transientTries < DECISION_TRANSIENT_DELAYS_MS.length) {
        await pacer.sleep(DECISION_TRANSIENT_DELAYS_MS[transientTries++]);
        continue;
      }
      throw err;
    }
    pacer.release(ticket, decisionUsageTokens(data && data.usage));
    const feedback = (data && (data.prompt_feedback || data.promptFeedback)) || null;
    const blocked = feedback && (feedback.block_reason || feedback.blockReason);
    if (blocked) {
      throw new DecisionError(`Gemini blocked this job description (${blocked})`, { status: 200, permanent: true });
    }
    if (!data || !data.answers || typeof data.answers !== 'object') {
      throw new DecisionError('Gemini Decision returned no answers', { status: 200 });
    }
    return data;
  }
}
