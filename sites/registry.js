// Site adapter registry, shared by every content script in this extension.
// Content scripts of one extension share a global object per frame, so the
// site files (sites/*.js) register into it and content.js reads from it.
//
// This file may run more than once in the same page (the toolbar click
// re-injects all content scripts), so everything here is idempotent:
// adapters are keyed by id and the first registration of an id is kept.

(() => {
  const existing = globalThis.JFSites;
  const adapters = (existing && existing._adapters) || new Map();

  function isExtensionContextValid() {
    try { return Boolean(chrome?.runtime?.id); } catch (_) { return false; }
  }

  const RELOADED = 'Extension was reloaded — refresh this page to continue.';

  // Only an invalid extension context means the page needs a refresh; a closed
  // port with a valid context is a worker restart and a retry will work.
  function messagingError(raw) {
    if (!isExtensionContextValid()) {
      const err = new Error(RELOADED);
      err.invalidated = true;
      return err;
    }
    const msg = raw || 'Extension messaging failed.';
    if (/message port closed|receiving end does not exist/i.test(msg)) {
      return new Error('Background worker restarted — try again.');
    }
    return new Error(msg);
  }

  // Promise wrapper around chrome.runtime.sendMessage that turns a reloaded
  // extension (orphaned content script) into a clear error instead of a hang.
  function sendMessage(payload) {
    return new Promise((resolve, reject) => {
      if (!isExtensionContextValid()) { reject(messagingError('')); return; }
      try {
        chrome.runtime.sendMessage(payload, (resp) => {
          let lastErr = null;
          try { lastErr = chrome.runtime.lastError; } catch (_) { lastErr = { message: '' }; }
          if (lastErr) { reject(messagingError(lastErr.message)); return; }
          resolve(resp);
        });
      } catch (e) {
        reject(messagingError(e?.message));
      }
    });
  }

  // Fetches a cross-origin URL through the service worker, which holds the
  // host permissions. Only hosts on the worker's allowlist are served. An
  // abort rejects at once; the worker's late response is ignored.
  function fetchViaBackground(url, { timeoutMs = 15000, signal } = {}) {
    if (signal && signal.aborted) return Promise.reject(new Error('Cancelled'));
    return new Promise((resolve, reject) => {
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        reject(new Error('Cancelled'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const finish = (fn, v) => {
        if (done) return;
        done = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        fn(v);
      };
      sendMessage({ type: 'FETCH_REMOTE', url, timeoutMs }).then((resp) => {
        if (!resp || !resp.success) finish(reject, new Error(resp?.error || `Could not fetch ${url}`));
        else finish(resolve, resp.text);
      }, (e) => finish(reject, e));
    });
  }

  // An error retrying cannot fix (removed job, no description source).
  function permanentError(message) {
    const err = new Error(message);
    err.permanent = true;
    return err;
  }

  // Same-origin fetch from the content script with the user's cookies, a hard
  // timeout, and a readable error on non-2xx.
  async function fetchText(url, init = {}, timeoutMs = 15000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const outer = init.signal;
    if (outer) {
      if (outer.aborted) ctrl.abort();
      else outer.addEventListener('abort', () => ctrl.abort(), { once: true });
    }
    try {
      const res = await fetch(url, { credentials: 'include', ...init, signal: ctrl.signal });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url, location.href).pathname}`);
      return text;
    } catch (e) {
      if (e?.name === 'AbortError') {
        throw new Error(outer?.aborted ? 'Cancelled' : `Timed out after ${timeoutMs / 1000}s`);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  // HTML string → readable plain text, keeping paragraph and list breaks.
  function htmlToText(html) {
    if (!html) return '';
    let doc;
    try {
      doc = new DOMParser().parseFromString(String(html), 'text/html');
    } catch (_) {
      // Pages enforcing Trusted Types can reject parseFromString; fall back
      // to tag stripping so screening still gets the text.
      return regexHtmlToText(html);
    }
    doc.querySelectorAll('script, style, noscript, template').forEach((n) => n.remove());
    doc.querySelectorAll('br').forEach((n) => n.replaceWith('\n'));
    doc.querySelectorAll('p, div, li, h1, h2, h3, h4, h5, h6, tr, section, ul, ol').forEach((n) => {
      n.append('\n');
    });
    doc.querySelectorAll('li').forEach((n) => n.prepend('- '));
    return normalizeText(doc.body ? doc.body.textContent : '');
  }

  function regexHtmlToText(html) {
    const entities = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" };
    const s = String(html)
      .replace(/<\s*(script|style|noscript|template)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
      .replace(/<\s*br\s*\/?>/gi, '\n')
      .replace(/<\s*li[^>]*>/gi, '\n- ')
      .replace(/<\s*\/\s*(p|div|li|h[1-6]|tr|section|ul|ol)\s*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (m) => entities[m] || m)
      .replace(/&#(\d+);/g, (_, n) => {
        const code = parseInt(n, 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : '';
      });
    return normalizeText(s);
  }

  function normalizeText(s) {
    return String(s || '')
      .replace(/ /g, ' ')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // Builds the text sent for screening: a short header the model can rely on,
  // then the description body.
  function composeJd({ title, company, location, extra, body }) {
    const head = [
      title ? `Job Title: ${title}` : '',
      company ? `Company: ${company}` : '',
      location ? `Location: ${location}` : '',
      extra || ''
    ].filter(Boolean).join('\n');
    return normalizeText([head, body].filter(Boolean).join('\n\n'));
  }

  // Re-injection runs the site files again; keeping the first adapter keeps
  // its caches (ids, boards) alive for the page's lifetime.
  function register(adapter) {
    if (!adapter || !adapter.id || adapters.has(adapter.id)) return;
    adapters.set(adapter.id, adapter);
  }

  // The first adapter whose matches() accepts the current URL, or null.
  function match(url) {
    let u;
    try { u = new URL(url || location.href); } catch (_) { return null; }
    for (const a of adapters.values()) {
      try { if (a.matches(u)) return a; } catch (_) { /* a broken matcher must not block the rest */ }
    }
    return null;
  }

  globalThis.JFSites = {
    _adapters: adapters,
    register,
    match,
    util: { sendMessage, fetchViaBackground, fetchText, htmlToText, normalizeText, composeJd, isExtensionContextValid, permanentError }
  };
})();
