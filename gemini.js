// Shared Gemini client. Loaded by the service worker via importScripts and by
// the options page via a <script> tag, so both use the same model default,
// request settings, and error handling.

const GEMINI_MODEL_DEFAULT = 'gemini-3.5-flash-lite';
const geminiEndpoint = (model) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

// Retry waits between attempts. Two retries max, so a bad moment at Google
// costs a few seconds instead of an error.
const GEMINI_RETRY_DELAYS_MS = [1000, 3000];

class GeminiError extends Error {
  constructor(message, { status = 0, retryable = false } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Gemini 2.x takes a token budget (0 = off); Gemini 3+ takes a level, where
// "minimal" is the fastest. Left unset, the model may think before every
// answer, which was most of the latency on a one-line verdict.
function thinkingConfigFor(model) {
  return /^gemini-2\./.test(model) ? { thinkingBudget: 0 } : { thinkingLevel: 'minimal' };
}

function stripFences(text) {
  if (!text) return '';
  let t = text.trim();
  if (t.startsWith('```')) {
    t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  }
  return t;
}

function extractJsonObject(text) {
  const stripped = stripFences(text);
  const first = stripped.indexOf('{');
  const last = stripped.lastIndexOf('}');
  if (first !== -1 && last !== -1 && last > first) {
    return stripped.slice(first, last + 1);
  }
  return stripped;
}

function apiErrorFrom(status, errText) {
  let detail = '';
  try {
    detail = JSON.parse(errText)?.error?.message || '';
  } catch (_) {
    detail = (errText || '').slice(0, 300);
  }
  if (status === 404) {
    const hint = `Check the model name in Options, or leave it blank to use ${GEMINI_MODEL_DEFAULT}.`;
    detail = [detail.replace(/\.$/, ''), hint].filter(Boolean).join('. ');
  }
  // A daily quota won't reset in a few seconds, so retrying only adds delay.
  const dailyQuota = status === 429 && /per ?day|daily/i.test(errText || '');
  const retryable = (status === 429 && !dailyQuota) || status >= 500;
  return new GeminiError(`Gemini API error ${status}${detail ? `: ${detail}` : ''}`, { status, retryable });
}

async function postGemini(apiKey, model, body, timeoutMs) {
  const url = `${geminiEndpoint(model)}?key=${encodeURIComponent(apiKey)}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    if (e?.name === 'TimeoutError') {
      throw new GeminiError(`Gemini did not respond within ${timeoutMs / 1000}s.`, { retryable: true });
    }
    throw new GeminiError(`Could not reach Gemini: ${e?.message || e}`, { retryable: true });
  }
  if (!res.ok) {
    throw apiErrorFrom(res.status, await res.text().catch(() => ''));
  }
  return res.json();
}

// Joins the answer parts, skipping any thought parts the model sends back.
function responseText(data) {
  const blocked = data?.promptFeedback?.blockReason;
  if (blocked) throw new GeminiError(`Gemini blocked this request (${blocked}).`);
  const candidate = data?.candidates?.[0];
  const text = (candidate?.content?.parts || [])
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
  if (text.trim()) return text;
  const reason = candidate?.finishReason;
  const policyStop = /SAFETY|PROHIBITED|BLOCKLIST|SPII|RECITATION/.test(reason || '');
  throw new GeminiError(
    reason ? `Gemini returned no answer (${reason}).` : 'Gemini returned no text content.',
    { retryable: !policyStop }
  );
}

// One request with thinking turned down. If the model rejects that setting
// (e.g. a custom model typed into Options with different rules), send the
// request again without it rather than failing.
async function geminiRequest(apiKey, model, body, timeoutMs) {
  const tuned = {
    ...body,
    generationConfig: { ...body.generationConfig, thinkingConfig: thinkingConfigFor(model) }
  };
  try {
    return responseText(await postGemini(apiKey, model, tuned, timeoutMs));
  } catch (e) {
    if (e.status !== 400 || !/thinking/i.test(e.message)) throw e;
    return responseText(await postGemini(apiKey, model, body, timeoutMs));
  }
}

// Retries only what can succeed on a second try: timeouts, network errors,
// rate limits, server errors, and empty or unparseable output.
async function withGeminiRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!e.retryable || attempt >= GEMINI_RETRY_DELAYS_MS.length) throw e;
      await sleep(GEMINI_RETRY_DELAYS_MS[attempt]);
    }
  }
}

// Asks for JSON matching `schema` (Gemini's OpenAPI-style schema) and returns
// the parsed object.
async function geminiJson(apiKey, model, { system, text, schema, maxOutputTokens = 1024, timeoutMs = 20000 }) {
  const body = {
    system_instruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: schema, maxOutputTokens }
  };
  return withGeminiRetry(async () => {
    const raw = await geminiRequest(apiKey, model, body, timeoutMs);
    try {
      return JSON.parse(extractJsonObject(raw));
    } catch (_) {
      throw new GeminiError('Could not parse response. Try again.', { retryable: true });
    }
  });
}

// Sends arbitrary content parts (text, inline PDF data) and returns plain text.
async function geminiText(apiKey, model, parts, { timeoutMs = 60000 } = {}) {
  const body = { contents: [{ role: 'user', parts }] };
  const text = await withGeminiRetry(() => geminiRequest(apiKey, model, body, timeoutMs));
  return text.trim();
}
