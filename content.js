(() => {
  if (window.__jfOverlayInjected) return;
  window.__jfOverlayInjected = true;

  const ROOT_ID = 'jf-overlay';
  const DEFAULT_TOP = 16;
  const DEFAULT_RIGHT = 16;
  const OVERLAY_W = 248;
  const RELOADED_MSG = 'Extension was reloaded — refresh this page';
  // List scanning (URL poll, DOM observer) only runs on hosts with an adapter;
  // everywhere else the overlay alone is injected.
  const SCAN_HOSTS = /(^|\.)(github\.com|symplicity\.com|linkedin\.com|jobright\.ai|joinhandshake\.com)$/i;

  // List scanning
  const BATCH = 20;
  const CONCURRENCY = 4;
  const FETCH_TIMEOUT_MS = 30000;
  // The background pacer may hold a request while it waits out a rate limit.
  const SCREEN_TIMEOUT_MS = 150000;
  // Sent to the worker so it gives up in the pacer before our timeout fires.
  const SCREEN_DEADLINE_MS = 140000;
  // Probes answer from the cache or the title prefilter only, never the API.
  const PROBE_TIMEOUT_MS = 15000;
  // A retryable error row is re-picked automatically this many times per page.
  const MAX_AUTO_RETRIES = 1;
  const VERDICTS_TIMEOUT_MS = 10000;
  const VERDICTS_CHUNK = 400;
  const REFRESH_THROTTLE_MS = 250;
  const URL_POLL_MS = 1000;
  const ONLY_APPLY_KEY = 'jfShowOnlyApply';

  const SYMBOL = { apply: '✓', skip: '✗', unsure: '?', error: '!', pending: '' };
  const WAIT_REASONS = { tokens: 'token limit', requests: 'request limit' };

  let root = null;
  let resultEl = null;
  let logClearTimer = null;
  let dragState = null;
  let pendingTimeoutId = null;
  let checkPending = false;
  const CHECK_TIMEOUT_S = 150;

  function isExtensionContextValid() {
    try { return Boolean(chrome?.runtime?.id); } catch (_) { return false; }
  }

  // Only a truly gone context means "reloaded"; a closed port while the
  // context is still valid is a worker restart, which a retry fixes.
  function messagingError(rawMsg) {
    if (!isExtensionContextValid()) {
      const err = new Error(RELOADED_MSG);
      err.invalidated = true;
      return err;
    }
    const msg = rawMsg || 'Extension messaging failed.';
    if (/message port closed|receiving end does not exist/i.test(msg)) {
      return new Error('Background worker restarted — try again');
    }
    return new Error(msg);
  }

  function safeSendMessage(payload, onResponse) {
    if (!isExtensionContextValid()) {
      onResponse(null, messagingError(''));
      return;
    }
    try {
      chrome.runtime.sendMessage(payload, (resp) => {
        let lastErr = null;
        try { lastErr = chrome.runtime.lastError; } catch (_) { lastErr = { message: '' }; }
        if (lastErr) {
          onResponse(null, messagingError(lastErr.message));
          return;
        }
        onResponse(resp, null);
      });
    } catch (e) {
      onResponse(null, messagingError(e?.message));
    }
  }

  function sendAndForget(payload) {
    safeSendMessage(payload, () => { /* fire-and-forget */ });
  }

  // Promise form with a hard timeout. Errors carry `invalidated` when the
  // extension context is gone, so callers can stop everything instead of
  // marking each job as failed.
  function sendMessageP(payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`No response after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      safeSendMessage(payload, (resp, err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          if (!isExtensionContextValid()) err.invalidated = true;
          reject(err);
          return;
        }
        resolve(resp);
      });
    });
  }

  function storageGet(keys, cb) {
    if (!isExtensionContextValid()) { cb({}); return; }
    try {
      chrome.storage.local.get(keys, (items) => {
        try { void chrome.runtime.lastError; } catch (_) { /* ignore */ }
        cb(items || {});
      });
    } catch (_) { cb({}); }
  }

  function storageSet(obj) {
    if (!isExtensionContextValid()) return;
    try { chrome.storage.local.set(obj); } catch (_) { /* context invalidated */ }
  }

  function clearPendingTimeout() {
    if (pendingTimeoutId) { clearTimeout(pendingTimeoutId); pendingTimeoutId = null; }
  }

  function startPendingTimeout(seconds) {
    clearPendingTimeout();
    pendingTimeoutId = setTimeout(() => {
      pendingTimeoutId = null;
      if (checkPending) endCheckPending();
      setError(`No response after ${seconds}s. The background worker may have stalled — try again, and if it persists check the extension service worker logs.`);
    }, seconds * 1000);
  }

  function $(sel, parent) { return (parent || root).querySelector(sel); }

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setHidden(el, hidden) {
    if (!el) return;
    if (hidden) { if (!el.hasAttribute('hidden')) el.setAttribute('hidden', ''); }
    else if (el.hasAttribute('hidden')) el.removeAttribute('hidden');
  }

  // Returns a live, attached overlay. If the host page tore our node out of the
  // DOM (SPA route change, React hydration-recovery re-render, an autofill
  // extension rewriting the document, etc.) our `root` variable still points at
  // a detached element — rebuild from scratch so the toggle keeps working
  // without a full page reload.
  function ensureOverlay() {
    if (root && root.isConnected) return root;
    root = null;
    return createOverlay();
  }

  function createOverlay() {
    if (root && root.isConnected) return root;
    root = document.createElement('div');
    root.id = ROOT_ID;
    root.setAttribute('data-jf-hidden', 'true');
    root.innerHTML = `
      <div class="jf-card" role="dialog" aria-label="JobFilter">
        <div class="jf-header">
          <div class="jf-drag" title="Drag to move" aria-label="Drag handle">
            <span></span><span></span>
            <span></span><span></span>
            <span></span><span></span>
          </div>
          <div class="jf-title">JobFilter</div>
          <button class="jf-close" type="button" aria-label="Close">&times;</button>
        </div>
        <div class="jf-body">
          <div class="jf-scan" hidden>
            <div class="jf-scan-head"></div>
            <div class="jf-scan-row">
              <button class="jf-btn jf-btn-primary" data-action="scan" type="button">Scan next ${BATCH}</button>
              <button class="jf-btn jf-btn-outline jf-stop" data-action="stop" type="button" hidden>Stop</button>
            </div>
            <div class="jf-scan-status" hidden></div>
            <div class="jf-scan-wait" hidden></div>
            <label class="jf-toggle">
              <input type="checkbox" class="jf-only-apply">
              <span>Show only Apply</span>
            </label>
          </div>
          <button class="jf-btn jf-btn-primary" data-action="check" type="button">Check this JD</button>
          <div class="jf-log-row">
            <button class="jf-btn jf-btn-outline" data-action="log" data-role="intern" type="button">Log intern</button>
            <button class="jf-btn jf-btn-outline" data-action="log" data-role="fulltime" type="button">Log full-time</button>
          </div>
          <div class="jf-result" data-empty="true"></div>
          <div class="jf-footer">
            <button class="jf-link" data-action="options" type="button">Profile: Options</button>
          </div>
        </div>
      </div>
    `;
    document.documentElement.appendChild(root);

    resultEl = $('.jf-result');

    $('.jf-close').addEventListener('click', hideOverlay);
    $('[data-action="check"]').addEventListener('click', onCheckClick);
    root.querySelectorAll('[data-action="log"]').forEach((btn) => {
      btn.addEventListener('click', () => onLogClick(btn.getAttribute('data-role')));
    });
    $('[data-action="scan"]').addEventListener('click', onScanClick);
    $('[data-action="stop"]').addEventListener('click', onStopClick);
    $('.jf-only-apply').addEventListener('change', onOnlyApplyChange);
    $('[data-action="options"]').addEventListener('click', openOptions);
    $('.jf-drag').addEventListener('mousedown', onDragStart);

    renderScanUI();
    return root;
  }

  function applyPosition(pos) {
    if (!root) return;
    if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
      // Clamp so the overlay fits inside the current viewport; a saved
      // position from a wider monitor would otherwise leave a thin sliver.
      const overlayW = OVERLAY_W;
      const overlayH = Math.min(root.offsetHeight || 260, window.innerHeight);
      const maxX = Math.max(0, window.innerWidth - overlayW);
      const maxY = Math.max(0, window.innerHeight - overlayH);
      const x = Math.max(0, Math.min(maxX, pos.x));
      const y = Math.max(0, Math.min(maxY, pos.y));
      // Far off this viewport: reset to the familiar top-right default
      // instead of pinning to an edge.
      const drifted = Math.abs(x - pos.x) > overlayW / 2 || Math.abs(y - pos.y) > overlayH / 2;
      if (drifted) {
        root.style.top = `${DEFAULT_TOP}px`;
        root.style.right = `${DEFAULT_RIGHT}px`;
        root.style.left = 'auto';
        return;
      }
      root.style.left = `${x}px`;
      root.style.top = `${y}px`;
      root.style.right = 'auto';
    } else {
      root.style.top = `${DEFAULT_TOP}px`;
      root.style.right = `${DEFAULT_RIGHT}px`;
      root.style.left = 'auto';
    }
  }

  function showOverlay() {
    ensureOverlay();
    storageGet(['overlayPosition'], (items) => {
      ensureOverlay();
      root.removeAttribute('data-jf-hidden');
      applyPosition(items?.overlayPosition || null);
      checkUrl(true);
      renderScanUI();
    });
  }

  function hideOverlay() {
    if (!root) return;
    root.setAttribute('data-jf-hidden', 'true');
  }

  function isOverlayVisible() {
    return Boolean(root && root.isConnected && root.getAttribute('data-jf-hidden') !== 'true');
  }

  function toggleOverlay() {
    // ensureOverlay rebuilds if our node was detached by the host page, so a
    // detached-but-non-null `root` can't make the toggle silently no-op.
    const wasHidden = !isOverlayVisible();
    ensureOverlay();
    if (wasHidden) showOverlay();
    else hideOverlay();
  }

  function onDragStart(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    const rect = root.getBoundingClientRect();
    dragState = {
      offsetX: e.clientX - rect.left,
      offsetY: e.clientY - rect.top
    };
    document.addEventListener('mousemove', onDragMove);
    document.addEventListener('mouseup', onDragEnd);
  }

  function onDragMove(e) {
    if (!dragState) return;
    const x = Math.max(0, Math.min(window.innerWidth - 40, e.clientX - dragState.offsetX));
    const y = Math.max(0, Math.min(window.innerHeight - 40, e.clientY - dragState.offsetY));
    root.style.left = `${x}px`;
    root.style.top = `${y}px`;
    root.style.right = 'auto';
  }

  function onDragEnd() {
    document.removeEventListener('mousemove', onDragMove);
    document.removeEventListener('mouseup', onDragEnd);
    if (!dragState) return;
    dragState = null;
    const x = parseInt(root.style.left, 10) || 0;
    const y = parseInt(root.style.top, 10) || 0;
    storageSet({ overlayPosition: { x, y } });
  }

  // Extension pages are not web-accessible, so only the worker can open them.
  function openOptions() {
    safeSendMessage({ type: 'OPEN_OPTIONS' }, (resp, err) => {
      if (err && err.invalidated) { setError(RELOADED_MSG); return; }
      if (err || !resp || !resp.success) {
        setError('Could not open Options — right-click the toolbar icon and choose Options.');
      }
    });
  }

  function setLoading(message) {
    if (logClearTimer) { clearTimeout(logClearTimer); logClearTimer = null; }
    resultEl.removeAttribute('data-empty');
    resultEl.innerHTML = `
      <div class="jf-loading">
        <span class="jf-spinner" aria-hidden="true"></span>
        <span>${escapeHtml(message)}</span>
      </div>
      <div class="jf-check-wait" hidden></div>
    `;
    renderWait();
  }

  function setError(message) {
    clearPendingTimeout();
    if (logClearTimer) { clearTimeout(logClearTimer); logClearTimer = null; }
    ensureOverlay();
    resultEl.removeAttribute('data-empty');
    resultEl.innerHTML = `
      <div class="jf-card-result jf-error">
        <div class="jf-badge jf-badge-error">ERROR</div>
        <div class="jf-reason">${escapeHtml(message)}</div>
      </div>
    `;
  }

  function setDecision(result) {
    if (logClearTimer) { clearTimeout(logClearTimer); logClearTimer = null; }
    resultEl.removeAttribute('data-empty');
    const raw = String(result.decision || result.verdict?.decision || '').toLowerCase();
    const decision = raw === 'apply' || raw === 'skip' ? raw : 'unsure';
    const cls = { apply: 'jf-apply', skip: 'jf-skip', unsure: 'jf-unsure' }[decision];
    const label = decision.toUpperCase();
    const reason = result.reason || result.verdict?.reason || '';
    resultEl.innerHTML = `
      <div class="jf-card-result ${cls}">
        <div class="jf-badge">${label}</div>
        <div class="jf-reason">${escapeHtml(reason)}</div>
      </div>
    `;
  }

  function setLogged(result) {
    resultEl.removeAttribute('data-empty');
    const wroteTo = result.updatedRange || result.requestedRange || '—';
    resultEl.innerHTML = `
      <div class="jf-card-result jf-logged">
        <div class="jf-logged-head">Logged ✓</div>
        <div class="jf-kv"><span>Company</span><strong>${escapeHtml(result.company || '—')}</strong></div>
        <div class="jf-kv"><span>Title</span><strong>${escapeHtml(result.title || '—')}</strong></div>
        <div class="jf-kv"><span>Date</span><strong>${escapeHtml(result.date || '—')}</strong></div>
        <div class="jf-kv"><span>Notes</span><strong>${escapeHtml(result.notes || '—')}</strong></div>
        <div class="jf-kv"><span>Wrote to</span><strong>${escapeHtml(wroteTo)}</strong></div>
      </div>
    `;
    if (logClearTimer) clearTimeout(logClearTimer);
    logClearTimer = setTimeout(() => {
      resultEl.innerHTML = '';
      resultEl.setAttribute('data-empty', 'true');
      logClearTimer = null;
    }, 10000);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  // ---------------------------------------------------------------------------
  // Check-JD page extraction
  // ---------------------------------------------------------------------------
  // The page text goes to the model, so it must never carry the application
  // form: field labels, EEO survey text, and above all values the browser or
  // an autofill extension filled in. Every scrape walks the live DOM and skips
  // form controls, forms, dialogs, page chrome and consent banners, and no path
  // ever reads document.body whole on a page that has an application form.

  // Elements whose whole subtree is never scraped.
  const SCRAPE_SKIP_TAGS = new Set([
    'script', 'style', 'noscript', 'template', 'iframe', 'frame', 'object', 'embed',
    'svg', 'canvas', 'video', 'audio', 'img', 'picture', 'map', 'head', 'link', 'meta',
    'form', 'input', 'textarea', 'select', 'option', 'optgroup', 'datalist', 'button',
    'label', 'fieldset', 'legend', 'output', 'meter', 'progress', 'dialog',
    'nav', 'aside', 'menu'
  ]);
  const SCRAPE_SKIP_SELECTOR = [
    '[contenteditable]:not([contenteditable="false"])',
    '[role="form"]', '[role="dialog"]', '[role="alertdialog"]', '[role="search"]',
    '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[role="complementary"]',
    '[role="menu"]', '[role="menubar"]', '[role="toolbar"]', '[role="tablist"]',
    '[role="textbox"]', '[role="combobox"]', '[role="listbox"]', '[role="searchbox"]',
    '[role="button"]', '[role="checkbox"]', '[role="radio"]', '[role="radiogroup"]',
    '[role="switch"]', '[role="slider"]', '[role="spinbutton"]', '[role="option"]',
    '#' + ROOT_ID, '.jf-mark'
  ].join(', ');
  // Cookie / consent banners and application-form containers, by id or class.
  const SCRAPE_SKIP_NAME_RE = /(^|[\s_-])(cookie|consent|onetrust|ot-sdk|cookiebot|cybotcookiebot|truste|osano|gdpr|cc-banner|cc-window|application[-_]?form|application--container|apply[-_]?form|survey[-_]?form|eeoc?|demographic)/i;
  // A field that makes the page an "application form" page. Search boxes don't.
  const APP_FIELD_SELECTOR = 'form, input:not([type="hidden"]):not([type="search"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="listbox"], [role="form"]';
  const BLOCK_TAGS = new Set([
    'address', 'article', 'blockquote', 'body', 'center', 'dd', 'details', 'dir', 'div',
    'dl', 'dt', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'header', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section', 'summary', 'table',
    'tbody', 'thead', 'tfoot', 'tr', 'ul'
  ]);
  const SCRAPE_SLACK = 1.2;

  function nameOf(el) {
    const cls = typeof el.className === 'string' ? el.className : (el.getAttribute && el.getAttribute('class')) || '';
    return (el.id || '') + ' ' + cls;
  }

  // header/footer are page chrome only as landmarks; inside an article or
  // section they are that block's own heading area (often the job title).
  function isChromeLandmark(el) {
    const p = el.parentElement;
    return !(p && p.closest('article, main, section, [role="main"], [role="article"]'));
  }

  function isSkipped(el, extraSkip) {
    const tag = el.localName;
    if (SCRAPE_SKIP_TAGS.has(tag)) return true;
    if ((tag === 'header' || tag === 'footer') && isChromeLandmark(el)) return true;
    try {
      if (el.matches(SCRAPE_SKIP_SELECTOR)) return true;
      if (extraSkip && el.matches(extraSkip)) return true;
    } catch (_) { /* bad selector */ }
    return SCRAPE_SKIP_NAME_RE.test(nameOf(el));
  }

  function isAppField(el) {
    if (el.closest('#' + ROOT_ID)) return false;
    if (el.closest('nav, header, [role="search"], [role="navigation"], [role="banner"]')) return false;
    return true;
  }

  function appFieldsIn(node) {
    if (!node || !node.querySelectorAll) return [];
    try {
      return [...node.querySelectorAll(APP_FIELD_SELECTOR)].filter(isAppField);
    } catch (_) {
      return [];
    }
  }

  // Text of `node` with skipped subtrees left out, roughly as innerText lays it
  // out (block breaks, list bullets, "term: value" for dt/dd). Live nodes honor
  // computed display/visibility; parsed documents (fetched HTML) fall back to
  // tag-based layout.
  function scrapeText(node, opts) {
    if (!node) return '';
    const o = opts || {};
    const limit = Math.ceil((o.maxChars || 20000) * SCRAPE_SLACK);
    const live = node.ownerDocument === document && node.isConnected;
    const out = [];
    let len = 0;
    const push = (s) => { out.push(s); len += s.length; };
    const breakLine = (n) => { push(n > 1 ? '\n\n' : '\n'); };

    function walk(el, pre) {
      if (len > limit) return;
      for (let c = el.firstChild; c; c = c.nextSibling) {
        if (len > limit) return;
        if (c.nodeType === 3) {
          const t = pre ? c.nodeValue : c.nodeValue.replace(/\s+/g, ' ');
          if (t) push(t);
          continue;
        }
        if (c.nodeType !== 1) continue;
        visit(c, pre);
      }
    }

    function visit(el, pre) {
      if (isSkipped(el, o.skip)) return;
      const tag = el.localName;
      let display = '';
      let childPre = pre || tag === 'pre';
      if (live) {
        let cs = null;
        try { cs = getComputedStyle(el); } catch (_) { cs = null; }
        if (cs) {
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return;
          display = cs.display;
          childPre = /^pre/.test(cs.whiteSpace || '');
        }
      } else if (el.hasAttribute('hidden') || /display\s*:\s*none/i.test(el.getAttribute('style') || '')) {
        return;
      }
      if (tag === 'br') { push('\n'); return; }
      if (tag === 'hr') { breakLine(1); return; }
      if (tag === 'dt') { breakLine(1); walk(el, childPre); push(': '); return; }
      if (tag === 'dd') { walk(el, childPre); breakLine(1); return; }
      if (tag === 'li') {
        breakLine(1);
        push('- ');
        walk(el, childPre);
        breakLine(1);
        return;
      }
      if (tag === 'td' || tag === 'th') { push(' '); walk(el, childPre); push(' '); return; }
      const block = live && display
        ? !/^inline/.test(display) && display !== 'contents'
        : BLOCK_TAGS.has(tag);
      const gap = tag === 'p' ? 2 : 1;
      if (block) breakLine(gap);
      else if (live && /^inline-/.test(display)) push(' ');
      walk(el, childPre);
      if (block) breakLine(gap);
      else if (live && /^inline-/.test(display)) push(' ');
    }

    if (isSkipped(node, o.skip) && node !== (node.ownerDocument && node.ownerDocument.body)) return '';
    walk(node, false);
    return out.join('')
      .replace(/[ \t\f\v ]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n+: /g, ': ')
      .replace(/:\s*: /g, ': ')
      .replace(/^- *\n+(?=\S)/gm, '- ')
      .replace(/^-[ \t]*$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // The largest subtree under `base` that holds no application field: the
  // children of field-bearing ancestors that are themselves field-free.
  function largestFormFreeBlock(base) {
    if (!base) return null;
    const fields = appFieldsIn(base);
    if (!fields.length) return base;
    const tainted = new Set();
    for (const f of fields) {
      for (let a = f; a && a !== base.parentElement; a = a.parentElement) {
        if (tainted.has(a)) break;
        tainted.add(a);
      }
    }
    let best = null;
    let bestLen = 0;
    for (const a of tainted) {
      for (const c of a.children) {
        // A field-free child can still sit inside the form itself (e.g. a
        // review summary echoing the applicant's answers), so skip anything
        // under a form within `base`. A form wrapping the whole page (as
        // older ASP.NET career sites do) contains `base` and is not skipped.
        if (tainted.has(c) || isSkipped(c)) continue;
        const f = c.closest('form, [role="form"]');
        if (f && base.contains(f)) continue;
        const n = (c.innerText || c.textContent || '').length;
        if (n > bestLen) { best = c; bestLen = n; }
      }
    }
    return best;
  }

  // Scrape `node`, but if it contains an application form, scrape only its
  // largest form-free block (plus the page h1 when that lies outside it).
  function scrapeSafe(node, opts) {
    if (!node) return '';
    if (!appFieldsIn(node).length) return scrapeText(node, opts);
    const block = largestFormFreeBlock(node);
    if (!block) return '';
    const text = scrapeText(block, opts);
    const h1 = document.querySelector('h1');
    if (h1 && !block.contains(h1) && !h1.closest('form') && !isSkipped(h1)) {
      const title = scrapeText(h1, opts);
      if (title && !text.includes(title)) return title + '\n' + text;
    }
    return text;
  }

  function qs(sel, parent) {
    try { return (parent || document).querySelector(sel); } catch (_) { return null; }
  }

  function qsa(sel, parent) {
    try { return [...(parent || document).querySelectorAll(sel)]; } catch (_) { return []; }
  }

  function joinParts(parts) {
    return parts.map((p) => (p || '').trim()).filter(Boolean).join('\n\n');
  }

  function parseHtml(html) {
    try {
      return new DOMParser().parseFromString(String(html || ''), 'text/html');
    } catch (_) {
      return null;
    }
  }

  function htmlToScrapedText(html, maxChars) {
    const doc = parseHtml(html);
    return doc && doc.body ? scrapeText(doc.body, { maxChars }) : '';
  }

  async function fetchSameOrigin(path, init) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(path, { credentials: 'same-origin', ...init, signal: ctrl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  function companyFromTitle(re) {
    const m = (document.title || '').match(re);
    return m ? m[1].trim() : '';
  }

  // ---- ATS references (the worker fetches these from the public APIs) ----

  function getGreenhouseUrlRef() {
    const host = (location.hostname || '').toLowerCase();
    if (!/(^|\.)greenhouse\.io$/.test(host)) return null;
    const sp = new URLSearchParams(location.search);
    const m = location.pathname.match(/^\/([\w.-]+)\/jobs\/(\d+)/);
    if (m && m[1] !== 'embed') return { board: m[1], id: m[2] };
    if (/^\/embed\/job_app/.test(location.pathname)) {
      const board = sp.get('for');
      const id = sp.get('token');
      if (board && /^[\w.-]+$/.test(board) && id && /^\d+$/.test(id)) return { board, id };
    }
    return null;
  }

  function getLeverRef() {
    const host = (location.hostname || '').toLowerCase();
    if (host !== 'jobs.lever.co' && host !== 'jobs.eu.lever.co') return null;
    const m = location.pathname.match(/^\/([\w.-]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (!m) return null;
    return { company: m[1], id: m[2], eu: host === 'jobs.eu.lever.co' };
  }

  function getAtsRef() {
    const gh = getGreenhouseUrlRef() || (() => {
      const e = getGreenhouseEmbedRef();
      return e ? { board: e.boardToken, id: e.jobId } : null;
    })();
    // EU-hosted boards are served by the EU API (boards-api.eu.greenhouse.io).
    if (gh) return { kind: 'greenhouse', board: gh.board, id: gh.id, eu: /(^|\.)eu\.greenhouse\.io$/i.test(location.hostname) };
    const lv = getLeverRef();
    if (lv) return { kind: 'lever', company: lv.company, id: lv.id, eu: lv.eu };
    return null;
  }

  // Greenhouse job boards are commonly embedded into a company's own careers page
  // via a cross-origin <iframe src="https://boards.greenhouse.io/embed/job_app?...">.
  // body.innerText on the host page never sees the iframe's content, so the scraped
  // text is just the company shell with no role info. We can't read the cross-origin
  // frame, but we CAN read the board token and job id from the top-frame DOM/URL and
  // hand them to the background worker, which fetches the real JD from Greenhouse's
  // public JSON API. On greenhouse.io itself the URL carries both. Returns
  // { boardToken, jobId } or null.
  function getGreenhouseEmbedRef() {
    const own = getGreenhouseUrlRef();
    if (own) return { boardToken: own.board, jobId: own.id };

    let boardToken = null;
    let jobId = null;

    // Job id: ?gh_jid=... on the host page URL is the canonical signal.
    try {
      jobId = new URLSearchParams(window.location.search).get('gh_jid') || null;
    } catch (_) { /* malformed search string */ }

    // Board token: the embed loader script carries ?for=<token>.
    const script = document.querySelector(
      'script[src*="greenhouse.io/embed/job_board/js"], script[src*="greenhouse.io/embed/job_board"]'
    );
    if (script && script.src) {
      const m = script.src.match(/[?&]for=([^&]+)/);
      if (m) { try { boardToken = decodeURIComponent(m[1]); } catch (_) { boardToken = m[1]; } }
    }

    // Fallback / also fills job id: the embed iframe src carries both for= and token=.
    // iframe.src is a plain string attribute — readable even though the frame is
    // cross-origin (we only read the attribute, never contentDocument).
    const iframe = document.querySelector(
      'iframe#grnhse_iframe, iframe[src*="greenhouse.io/embed/job_app"]'
    );
    if (iframe && iframe.src) {
      try {
        const u = new URL(iframe.src, window.location.href);
        if (!boardToken) boardToken = u.searchParams.get('for');
        if (!jobId) jobId = u.searchParams.get('token');
      } catch (_) { /* unparseable iframe src */ }
    }

    if (boardToken && jobId) return { boardToken, jobId };
    return null;
  }

  // ---- Per-site DOM extractors (synchronous) ----

  function extractGreenhouse(maxChars) {
    const opts = { maxChars };
    const desc = qs('.job__description');
    if (desc) {
      const company = companyFromTitle(/ at (.+)$/);
      return joinParts([
        scrapeText(qs('.job__title'), opts),
        company ? 'Company: ' + company : '',
        scrapeSafe(desc, opts)
      ]);
    }
    // Legacy board layout.
    const legacy = qs('#content');
    if (legacy) {
      return joinParts([
        scrapeText(qs('.app-title'), opts),
        scrapeText(qs('.company-name'), opts),
        scrapeText(qs('#header .location, .location'), opts),
        scrapeSafe(legacy, opts)
      ]);
    }
    return '';
  }

  const LEVER_CATEGORY_LABELS = [
    ['location', 'Location'], ['department', 'Team'], ['commitment', 'Commitment'], ['workplaceTypes', 'Workplace']
  ];

  function leverFromDoc(doc, maxChars) {
    const opts = { maxChars };
    const title = scrapeText(qs('.posting-headline h2', doc), opts);
    const cats = qs('.posting-categories', doc);
    const catLines = [];
    if (cats) {
      for (const [cls, label] of LEVER_CATEGORY_LABELS) {
        const v = scrapeText(qs('.' + cls, cats), opts).replace(/\s*\/\s*$/, '').trim();
        if (v) catLines.push(label + ': ' + v);
      }
      if (!catLines.length) catLines.push(scrapeText(cats, opts));
    }
    const sections = qsa('.posting-page .section', doc)
      .filter((s) => !s.matches('.posting-header, .last-section-apply'))
      .map((s) => scrapeSafe(s, opts));
    const company = (doc === document ? companyFromTitle(/^(.+?) - /) : '');
    return {
      header: joinParts([title || scrapeText(qs('.posting-header h2, .main-header h2', doc), opts), company ? 'Company: ' + company : '', catLines.join('\n')]),
      body: joinParts(sections)
    };
  }

  function extractLever(maxChars) {
    const { header, body } = leverFromDoc(document, maxChars);
    return body ? joinParts([header, body]) : header;
  }

  // "Location: …", "Employment Type: …" from Ashby's left pane (div > h2 + value).
  function ashbyFacts(maxChars) {
    const pane = qs('.ashby-job-posting-left-pane');
    if (!pane) return '';
    const opts = { maxChars };
    const lines = [];
    for (const group of pane.querySelectorAll('h2, h3')) {
      const box = group.parentElement;
      if (!box || box === pane) continue;
      const label = scrapeText(group, opts);
      const value = scrapeText(box, { maxChars, skip: 'h2, h3' }).replace(/^- /gm, '').replace(/\n+/g, '; ');
      if (label && value) lines.push(label + ': ' + value);
    }
    return lines.length ? lines.join('\n') : scrapeText(pane, opts);
  }

  function extractAshby(maxChars) {
    const opts = { maxChars };
    const title = scrapeText(qs('.ashby-job-posting-heading, h1'), opts);
    const company = companyFromTitle(/ @ (.+)$/);
    // The right pane holds the description on the Overview tab and the
    // application form on the Application tab; never scrape the form.
    const right = qs('.ashby-job-posting-right-pane');
    const body = right && !appFieldsIn(right).length
      ? scrapeText(right, { maxChars, skip: '[class*="ashby-job-posting-right-pane-tab"]' })
      : '';
    return joinParts([title, company ? 'Company: ' + company : '', ashbyFacts(maxChars), body]);
  }

  function extractWorkday(maxChars) {
    const opts = { maxChars };
    const details = qs('[data-automation-id="job-posting-details"]');
    if (details) {
      const header = qs('[data-automation-id="jobPostingHeader"]');
      const title = header && !details.contains(header) ? scrapeText(header, opts) : '';
      return joinParts([title, scrapeSafe(details, opts)]);
    }
    return joinParts([
      scrapeText(qs('[data-automation-id="jobPostingHeader"]'), opts),
      scrapeText(qs('[data-automation-id="locations"]'), opts),
      scrapeText(qs('[data-automation-id="time"]'), opts),
      scrapeSafe(qs('[data-automation-id="jobPostingDescription"]'), opts)
    ]);
  }

  const ICIMS_SKIP = '.iCIMS_JobOptions, .iCIMS_JobOptionsMobile, .iCIMS_jobSocialOptions, .iCIMS_SubHeader_Job, .iCIMS_SubHeader_Connect, .iCIMS_InfoMsg_Connect, .iCIMS_PageFooter, .iCIMS_Navigation, .iCIMS_Logo, .iCIMS_TopHeader, [class*="addthis"]';

  function extractIcimsFrom(doc, maxChars) {
    const content = qs('.iCIMS_JobContent', doc) || qs('.iCIMS_JobContainer', doc);
    if (!content) return '';
    const text = scrapeSafeIn(content, { maxChars, skip: ICIMS_SKIP });
    const h1 = qs('h1', doc);
    const title = h1 && !content.contains(h1) ? scrapeText(h1, { maxChars }) : '';
    return joinParts([title, text]);
  }

  // scrapeSafe for nodes that may live in another (same-origin) document.
  function scrapeSafeIn(node, opts) {
    if (node.ownerDocument === document) return scrapeSafe(node, opts);
    if (!appFieldsIn(node).length) return scrapeText(node, opts);
    const block = largestFormFreeBlock(node);
    return block ? scrapeText(block, opts) : '';
  }

  function extractIcims(maxChars) {
    // Some portals embed the posting in <iframe id="icims_content_iframe">;
    // same-origin frames are readable, cross-origin ones throw.
    try {
      const frame = document.querySelector('iframe#icims_content_iframe');
      const fdoc = frame && frame.contentDocument;
      if (fdoc) {
        const inner = extractIcimsFrom(fdoc, maxChars);
        if (inner) return inner;
      }
    } catch (_) { /* cross-origin iframe */ }
    return extractIcimsFrom(document, maxChars);
  }

  function selectorExtractor(selector) {
    return (maxChars) => scrapeSafe(qs(selector), { maxChars });
  }

  // Host test → extractor. First match with non-empty text wins.
  const SITE_EXTRACTORS = [
    [(h) => h.includes('linkedin.com'), selectorExtractor('#job-details, .jobs-description__content')],
    [(h) => h.includes('symplicity.com'), selectorExtractor('.content-container-inner')],
    [(h) => h.includes('myworkdayjobs') || h.includes('workday'), extractWorkday],
    [(h) => h.endsWith('greenhouse.io'), extractGreenhouse],
    [(h) => h.includes('icims.com') || !!document.querySelector('iframe#icims_content_iframe'), extractIcims],
    [(h) => h === 'jobs.lever.co' || h === 'jobs.eu.lever.co', extractLever],
    [(h) => h === 'jobs.ashbyhq.com', extractAshby]
  ];
  // Sites whose page, minus the job panes, is only the application form:
  // no generic or body fallback there.
  const NO_FALLBACK_HOSTS = /(^|\.)(jobs\.ashbyhq\.com|jobs\.lever\.co|jobs\.eu\.lever\.co)$/;
  const GENERIC_SELECTOR = 'main, [role="main"], #main-content, .job-description, .posting-body, .iCIMS_JobContainer';

  function capText(text, maxChars) {
    return text.length > maxChars ? text.slice(0, maxChars) : text;
  }

  // Synchronous, DOM-only page text. Never includes form controls, forms,
  // dialogs or page chrome, and never the whole body of a page with an
  // application form (only its largest form-free block).
  function getPageText(maxChars) {
    const host = (window.location.hostname || '').toLowerCase();
    let text = '';
    for (const [test, extract] of SITE_EXTRACTORS) {
      let hit = false;
      try { hit = test(host); } catch (_) { hit = false; }
      if (!hit) continue;
      try { text = extract(maxChars) || ''; } catch (_) { text = ''; }
      if (text) break;
    }
    if (!text && !NO_FALLBACK_HOSTS.test(host)) {
      const generic = qs(GENERIC_SELECTOR);
      if (generic) text = scrapeSafe(generic, { maxChars });
      if (!text && document.body) text = scrapeSafe(document.body, { maxChars });
    }
    return capText(text, maxChars);
  }

  // ---- Same-origin API reads (Check JD only) ----

  // Workday: /<locale?>/<site>/job/<loc>/<slug> → /wday/cxs/<tenant>/<site>/job/<loc>/<slug>
  async function fetchWorkdayText(maxChars) {
    const host = (location.hostname || '').toLowerCase();
    if (!/\.myworkdayjobs\.com$/.test(host)) return '';
    const segs = location.pathname.split('/').filter(Boolean);
    let i = segs[0] && /^[a-z]{2}(-[A-Za-z]{2})?$/.test(segs[0]) ? 1 : 0;
    const site = segs[i];
    const jobAt = segs.indexOf('job', i + 1);
    if (!site || jobAt !== i + 1) return '';
    let rest = segs.slice(jobAt);
    const applyAt = rest.indexOf('apply');
    if (applyAt > 0) rest = rest.slice(0, applyAt);
    if (rest.length < 2) return '';
    const tenant = host.split('.')[0];
    const path = `/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(site)}/${rest.map(encodeURIComponent).join('/')}`;
    const res = await fetchSameOrigin(path, { headers: { Accept: 'application/json' } });
    const data = await res.json();
    const ji = (data && data.jobPostingInfo) || {};
    const body = htmlToScrapedText(ji.jobDescription, maxChars);
    if (!body) return '';
    const locs = [ji.location].concat(Array.isArray(ji.additionalLocations) ? ji.additionalLocations : []).filter(Boolean);
    const org = data.hiringOrganization && data.hiringOrganization.name;
    return joinParts([
      [
        ji.title ? 'Job Title: ' + ji.title : '',
        org ? 'Company: ' + org : '',
        locs.length ? 'Location: ' + locs.join('; ') : '',
        ji.country && ji.country.descriptor ? 'Country: ' + ji.country.descriptor : '',
        ji.remoteType ? 'Remote type: ' + ji.remoteType : '',
        ji.timeType ? 'Time type (as listed by Workday): ' + ji.timeType : ''
      ].filter(Boolean).join('\n'),
      body
    ]);
  }

  // Ashby: the posting page's own single-posting GraphQL read (same origin).
  async function fetchAshbyText(maxChars) {
    if ((location.hostname || '').toLowerCase() !== 'jobs.ashbyhq.com') return '';
    const m = location.pathname.match(/^\/([^/]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (!m) return '';
    const query = 'query ApiJobPosting($organizationHostedJobsPageName: String!, $jobPostingId: String!) { jobPosting(organizationHostedJobsPageName: $organizationHostedJobsPageName, jobPostingId: $jobPostingId) { id title departmentName locationName secondaryLocationNames workplaceType employmentType descriptionHtml compensationTierSummary compensationTiers { tierSummary } } }';
    const res = await fetchSameOrigin('/api/non-user-graphql?op=ApiJobPosting', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operationName: 'ApiJobPosting',
        variables: { organizationHostedJobsPageName: decodeURIComponent(m[1]), jobPostingId: m[2] },
        query
      })
    });
    const data = await res.json();
    const jp = data && data.data && data.data.jobPosting;
    if (!jp) return '';
    const body = htmlToScrapedText(jp.descriptionHtml, maxChars);
    if (!body) return '';
    const company = companyFromTitle(/ @ (.+)$/);
    let facts = ashbyFacts(maxChars);
    if (!facts) {
      const locs = [jp.locationName].concat(Array.isArray(jp.secondaryLocationNames) ? jp.secondaryLocationNames : []).filter(Boolean);
      const tiers = Array.isArray(jp.compensationTiers) ? jp.compensationTiers.map((t) => t && t.tierSummary).filter(Boolean) : [];
      facts = [
        locs.length ? 'Location: ' + locs.join('; ') : '',
        jp.employmentType ? 'Employment Type: ' + jp.employmentType : '',
        jp.workplaceType ? 'Location Type: ' + jp.workplaceType : '',
        jp.departmentName ? 'Department: ' + jp.departmentName : '',
        tiers.length ? 'Compensation: ' + tiers.join('; ') : (jp.compensationTierSummary ? 'Compensation: ' + jp.compensationTierSummary : '')
      ].filter(Boolean).join('\n');
    }
    return joinParts([jp.title ? 'Job Title: ' + jp.title : '', company ? 'Company: ' + company : '', facts, body]);
  }

  // Lever: the /apply page has no description; read the posting page itself.
  async function fetchLeverText(maxChars) {
    const ref = getLeverRef();
    if (!ref) return '';
    const res = await fetchSameOrigin(`/${encodeURIComponent(ref.company)}/${encodeURIComponent(ref.id)}`, { headers: { Accept: 'text/html' } });
    const doc = parseHtml(await res.text());
    if (!doc) return '';
    const { header, body } = leverFromDoc(doc, maxChars);
    if (!body) return '';
    const company = companyFromTitle(/^(.+?) - /);
    return joinParts([header, company && !header.includes('Company: ') ? 'Company: ' + company : '', body]);
  }

  // Page text for Check JD: a same-origin API read where the ATS offers one
  // (fuller than a half-rendered SPA, and it works on the application tab),
  // else the DOM extraction.
  async function getCheckJdText(maxChars) {
    const host = (location.hostname || '').toLowerCase();
    const remote = [];
    if (/\.myworkdayjobs\.com$/.test(host)) remote.push(fetchWorkdayText);
    if (host === 'jobs.ashbyhq.com') remote.push(fetchAshbyText);
    // Lever: only when the page itself lacks the description (e.g. /apply).
    if (getLeverRef() && !qs('.posting-page .section:not(.posting-header):not(.last-section-apply)')) remote.push(fetchLeverText);
    for (const read of remote) {
      try {
        const text = await read(maxChars);
        if (text) return capText(text, maxChars);
      } catch (_) { /* fall back to the DOM */ }
    }
    return getPageText(maxChars);
  }

  // A job-list page shows many postings at once, so scraping it would mix them.
  // On those pages Check JD / Log use only the job the user has open, read
  // through the site adapter's own detail source.
  function selectedJobId(adapterId) {
    let u;
    try { u = new URL(location.href); } catch (_) { return null; }
    if (adapterId === 'nuworks') {
      const id = u.searchParams.get('currentJobId') || '';
      return /^[0-9a-f]{32}$/i.test(id) ? id : null;
    }
    if (adapterId === 'linkedin') {
      const id = u.searchParams.get('currentJobId') || '';
      return /^\d{6,}$/.test(id) ? id : null;
    }
    if (adapterId === 'handshake') {
      const m = u.pathname.match(/\/job-search\/(\d+)/);
      return m ? m[1] : null;
    }
    return null;
  }

  // Returns null when this is not a list page, { error } when it is one but no
  // single job is open, or { text, url } for the open job.
  async function getSelectedJobText(maxChars) {
    if (!isScanHost()) return null;
    const a = adapter || matchAdapter();
    if (!a) return null;
    const label = String(a.label || 'job').replace(/\s+list$/i, '');
    const id = selectedJobId(a.id);
    if (!id) {
      return { error: `This is a ${label} list with many jobs. Open one job to check it, or use Scan next 20.` };
    }
    const key = `${a.id}:${id}`;
    const job = safeListJobs(a).find((j) => j.key === key) ||
      { key, id, title: '', company: '', location: '', url: location.href };
    const ctrl = new AbortController();
    const text = await withTimeout(
      Promise.resolve().then(() => a.fetchJd(job, { signal: ctrl.signal })),
      FETCH_TIMEOUT_MS,
      () => ctrl.abort(),
      'Timed out reading the selected job'
    );
    const out = String(text || '').trim();
    if (!out) return { error: 'Could not read the selected job. Try again, or open it on its own page.' };
    return { text: out.slice(0, maxChars), url: job.url || location.href };
  }

  async function buildCheckJdPayload(maxChars) {
    const selected = await getSelectedJobText(maxChars);
    if (selected && selected.error) throw new Error(selected.error);
    if (selected) return { text: selected.text, url: selected.url, atsRef: null, greenhouseRef: null };
    let text = '';
    try { text = await getCheckJdText(maxChars); } catch (_) { text = ''; }
    if (!text) { try { text = getPageText(maxChars); } catch (_) { text = ''; } }
    let atsRef = null;
    let greenhouseRef = null;
    try { atsRef = getAtsRef(); } catch (_) { atsRef = null; }
    try { greenhouseRef = getGreenhouseEmbedRef(); } catch (_) { greenhouseRef = null; }
    return { text, url: window.location.href, atsRef, greenhouseRef };
  }

  function endCheckPending() {
    checkPending = false;
    if (!activeScan) clearWait();
    renderWait();
  }

  function onCheckClick() {
    checkPending = true;
    setLoading('Checking JD…');
    // The worker may hold the request for up to ~140s while pacing.
    startPendingTimeout(CHECK_TIMEOUT_S);
    // Same-origin ATS reads (Workday CXS, Ashby, Lever) are bounded by
    // fetchSameOrigin's own timeout, well inside CHECK_TIMEOUT_S.
    buildCheckJdPayload(20000).catch((e) => {
      clearPendingTimeout();
      endCheckPending();
      setError(e?.message || 'Could not read this job.');
      return null;
    }).then((payload) => {
      if (!payload) return;
      const { text, url, atsRef, greenhouseRef } = payload;
      safeSendMessage(
        {
          type: 'CHECK_JD',
          text,
          url,
          // atsRef: { kind:'greenhouse', board, id } | { kind:'lever', company, id, eu }.
          // greenhouseRef is kept for workers that only know the older field.
          atsRef,
          greenhouseRef
        },
        (resp, err) => {
          clearPendingTimeout();
          endCheckPending();
          if (err) { setError(err.message); return; }
          if (!resp || !resp.success) { setError(resp?.error || 'Unknown error.'); return; }
          setDecision(resp);
        }
      );
    });
  }

  function onLogClick(role) {
    const label = role === 'fulltime' ? 'full-time' : 'intern';
    setLoading(`Logging ${label} job…`);
    startPendingTimeout(120);
    getSelectedJobText(15000).catch((e) => ({ error: e?.message || 'Could not read the selected job.' })).then((selected) => {
      if (selected && selected.error) { clearPendingTimeout(); setError(selected.error); return; }
      sendLogJob(role, selected);
    });
  }

  function sendLogJob(role, selected) {
    let greenhouseRef = null;
    if (!selected) { try { greenhouseRef = getGreenhouseEmbedRef(); } catch (_) { greenhouseRef = null; } }
    safeSendMessage(
      {
        type: 'LOG_JOB',
        role,
        text: selected ? selected.text : getPageText(15000),
        url: selected ? selected.url : window.location.href,
        greenhouseRef
      },
      (resp, err) => {
        clearPendingTimeout();
        if (err) { setError(err.message); return; }
        if (!resp || !resp.success) { setError(resp?.error || 'Unknown error.'); return; }
        setLogged(resp);
      }
    );
  }

  // ---------------------------------------------------------------------------
  // List scanning and page marks
  // ---------------------------------------------------------------------------

  // key -> { state: 'apply'|'skip'|'unsure'|'error'|'pending', reason }
  const marks = new Map();
  const inFlight = new Set();
  // Keys already asked of GET_VERDICTS by the automatic pass, so every DOM
  // mutation batch does not re-send the whole list.
  const cacheAsked = new Set();
  // Per page session: keys whose error cannot be fixed by retrying, and how
  // many times each key has failed.
  const permanentKeys = new Set();
  const errorCounts = new Map();
  let scanSeq = 0;

  let adapter = null;
  let lastUrl = null;
  let lastJobs = [];
  // el -> markHost for every row marked by the previous pass, so rows that
  // drop out of the list (or lose their mark) get cleaned up.
  let markedEls = new Map();
  let observer = null;
  let refreshTimer = null;
  let lastRefreshAt = 0;
  let urlPollTimer = null;
  let invalidated = false;
  let showOnlyApply = false;

  let activeScan = null;
  let lastScan = null;
  let waitUntil = 0;
  let waitReason = '';
  let waitTimer = null;

  function getRegistry() {
    const reg = globalThis.JFSites;
    return reg && typeof reg.match === 'function' ? reg : null;
  }

  function matchAdapter() {
    const reg = getRegistry();
    if (!reg) return null;
    try {
      const a = reg.match(location.href);
      return a && typeof a.listJobs === 'function' && typeof a.fetchJd === 'function' ? a : null;
    } catch (_) {
      return null;
    }
  }

  function safeListJobs(a) {
    if (!a) return [];
    let raw;
    try { raw = a.listJobs(); } catch (_) { return []; }
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const j of raw) {
      if (!j || typeof j.key !== 'string' || !j.key || seen.has(j.key)) continue;
      if (!(j.el instanceof Element)) continue;
      seen.add(j.key);
      if (!(j.markHost instanceof Element)) j.markHost = j.el;
      out.push(j);
    }
    return out;
  }

  function normalizeVerdict(v) {
    const d = String(v?.decision || '').toLowerCase();
    const state = d === 'apply' || d === 'skip' || d === 'unsure' ? d : 'unsure';
    return { state, reason: String(v?.reason || '') };
  }

  function setMark(key, mark) {
    if (mark) marks.set(key, mark);
    else marks.delete(key);
    scheduleRefresh(true);
  }

  function badgeTitle(mark) {
    if (mark.state === 'pending') return 'Checking…';
    if (mark.reason) return mark.reason;
    return { apply: 'Apply', skip: 'Skip', unsure: 'Unsure', error: 'Error' }[mark.state] || '';
  }

  function swallowClick(e) {
    e.preventDefault();
    e.stopPropagation();
  }

  function hostBadges(host) {
    const out = [];
    for (const c of host.children) {
      if (c.classList && c.classList.contains('jf-mark')) out.push(c);
    }
    return out;
  }

  // One pass over the current rows. Rows whose attribute and badge already
  // match are skipped without writes, which keeps this cheap on long lists.
  function applyMarks(jobs) {
    const nextMarked = new Map();
    const jobEls = new Set();
    for (const job of jobs) {
      jobEls.add(job.el);
      const mark = marks.get(job.key);
      const el = job.el;
      const host = job.markHost;
      if (!mark) {
        if (el.hasAttribute('data-jf-verdict')) el.removeAttribute('data-jf-verdict');
        for (const b of hostBadges(host)) b.remove();
        continue;
      }
      nextMarked.set(el, host);
      if (el.getAttribute('data-jf-verdict') !== mark.state) el.setAttribute('data-jf-verdict', mark.state);
      const badges = hostBadges(host);
      let badge = badges[0];
      for (let i = 1; i < badges.length; i++) badges[i].remove();
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'jf-mark';
        badge.setAttribute('aria-hidden', 'true');
        // Some cards wrap the whole body in a link; the badge is for hovering.
        badge.addEventListener('click', swallowClick, true);
        host.appendChild(badge);
      }
      if (badge.getAttribute('data-jf-key') !== job.key) badge.setAttribute('data-jf-key', job.key);
      if (badge.getAttribute('data-jf-state') !== mark.state) badge.setAttribute('data-jf-state', mark.state);
      setText(badge, SYMBOL[mark.state] || '');
      const title = badgeTitle(mark);
      if (badge.getAttribute('title') !== title) badge.setAttribute('title', title);
    }
    for (const [el, host] of markedEls) {
      if (jobEls.has(el) || !el.isConnected) continue;
      el.removeAttribute('data-jf-verdict');
      for (const b of hostBadges(host)) b.remove();
    }
    markedEls = nextMarked;
  }

  function clearAllMarksFromPage() {
    for (const [el, host] of markedEls) {
      try {
        el.removeAttribute('data-jf-verdict');
        for (const b of hostBadges(host)) b.remove();
      } catch (_) { /* detached */ }
    }
    markedEls = new Map();
  }

  function pageCounts(jobs) {
    const c = { apply: 0, skip: 0, unsure: 0, error: 0, pending: 0, unscanned: 0 };
    for (const j of jobs) {
      const m = marks.get(j.key);
      if (!m) c.unscanned++;
      else c[m.state]++;
    }
    return c;
  }

  // Asks the worker for cached verdicts of rows we have not seen yet. Local
  // storage lookup only, so it runs even with the overlay hidden.
  function requestCachedVerdicts(jobs) {
    if (invalidated) return;
    const keys = [];
    for (const j of jobs) {
      if (!marks.has(j.key) && !cacheAsked.has(j.key)) keys.push(j.key);
    }
    if (!keys.length) return;
    keys.forEach((k) => cacheAsked.add(k));
    for (let i = 0; i < keys.length; i += VERDICTS_CHUNK) {
      const chunk = keys.slice(i, i + VERDICTS_CHUNK);
      loadVerdicts(chunk).catch((e) => {
        if (e && e.invalidated) { handleInvalidated(); return; }
        // Let a later pass retry these, without hammering a failing worker.
        setTimeout(() => chunk.forEach((k) => cacheAsked.delete(k)), 10000);
      });
    }
  }

  async function loadVerdicts(keys) {
    if (!keys.length) return 0;
    const resp = await sendMessageP({ type: 'GET_VERDICTS', keys }, VERDICTS_TIMEOUT_MS);
    if (!resp || !resp.success) throw new Error(resp?.error || 'Could not read saved verdicts');
    const verdicts = resp.verdicts && typeof resp.verdicts === 'object' ? resp.verdicts : {};
    let n = 0;
    for (const key of keys) {
      const v = verdicts[key];
      if (!v) continue;
      const cur = marks.get(key);
      if (cur && cur.state !== 'error') continue;
      if (inFlight.has(key)) continue;
      marks.set(key, normalizeVerdict(v));
      n++;
    }
    if (n) scheduleRefresh(true);
    return n;
  }

  function scheduleRefresh(urgent) {
    if (refreshTimer || invalidated) return;
    const wait = urgent ? 16 : Math.max(0, REFRESH_THROTTLE_MS - (Date.now() - lastRefreshAt));
    refreshTimer = setTimeout(runRefresh, wait);
  }

  function runRefresh() {
    refreshTimer = null;
    lastRefreshAt = Date.now();
    if (!isExtensionContextValid()) { handleInvalidated(); return; }
    checkUrl(false);
    if (!adapter) { lastJobs = []; renderScanUI(); return; }
    const jobs = safeListJobs(adapter);
    lastJobs = jobs;
    try { applyMarks(jobs); } catch (_) { /* never let marking break the overlay */ }
    requestCachedVerdicts(jobs);
    renderScanUI();
  }

  function isOwnNode(n) {
    return n && n.nodeType === 1 && n.classList.contains('jf-mark');
  }

  // Mutations produced by inserting or updating our own badges are ignored so
  // marking does not feed back into itself. Removals always count: a host
  // re-render that strips a badge must put it back.
  function isOwnMutation(r) {
    const t = r.target;
    if (t && t.nodeType === 1 && t.closest && t.closest('.jf-mark')) return true;
    if (r.removedNodes.length) return false;
    if (!r.addedNodes.length) return false;
    for (const n of r.addedNodes) if (!isOwnNode(n)) return false;
    return true;
  }

  function onMutations(records) {
    for (const r of records) {
      if (!isOwnMutation(r)) { scheduleRefresh(false); return; }
    }
  }

  function startObserver() {
    if (observer || invalidated || !document.body) return;
    try {
      observer = new MutationObserver(onMutations);
      observer.observe(document.body, { childList: true, subtree: true });
    } catch (_) { observer = null; }
  }

  function stopObserver() {
    if (observer) { try { observer.disconnect(); } catch (_) { /* ignore */ } observer = null; }
  }

  function updateOnlyApplyAttr() {
    const html = document.documentElement;
    const on = Boolean(adapter && showOnlyApply && !invalidated);
    if (on && !html.hasAttribute('data-jf-only-apply')) html.setAttribute('data-jf-only-apply', '');
    else if (!on && html.hasAttribute('data-jf-only-apply')) html.removeAttribute('data-jf-only-apply');
  }

  // SPA routers change the URL without reloading, and some matchers also look
  // at the DOM (the list can render after the URL changes), so the poll
  // re-matches every tick; listing and marking only rerun when something moved.
  function isScanHost() {
    return SCAN_HOSTS.test(location.hostname || '');
  }

  function checkUrl(force, rematch) {
    if (invalidated || !isScanHost()) return;
    const href = location.href;
    const urlChanged = href !== lastUrl;
    if (!force && !urlChanged && !rematch) return;
    lastUrl = href;
    const next = matchAdapter();
    if (!force && !urlChanged && next === adapter) return;
    if (next !== adapter) {
      if (!next) clearAllMarksFromPage();
      adapter = next;
    }
    if (adapter) startObserver();
    else stopObserver();
    updateOnlyApplyAttr();
    scheduleRefresh(true);
    renderScanUI();
  }

  function handleInvalidated() {
    if (invalidated) return;
    invalidated = true;
    stopObserver();
    if (urlPollTimer) { clearInterval(urlPollTimer); urlPollTimer = null; }
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    clearWait();
    // Nothing can mark or unhide rows any more, so stop hiding skip rows.
    updateOnlyApplyAttr();
    if (activeScan) {
      const s = activeScan;
      s.kind = 'invalid';
      try { s.ctrl.abort(); } catch (_) { /* ignore */ }
      finishScan(s);
    } else {
      lastScan = { finished: true, kind: 'invalid', counts: emptyCounts() };
    }
    renderScanUI();
  }

  function emptyCounts() {
    return { apply: 0, skip: 0, unsure: 0, error: 0 };
  }

  function withTimeout(promise, ms, onTimeout, message) {
    let timer = null;
    const t = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { onTimeout && onTimeout(); } catch (_) { /* ignore */ }
        reject(new Error(message));
      }, ms);
    });
    return Promise.race([promise, t]).finally(() => clearTimeout(timer));
  }

  function newScanId() {
    scanSeq++;
    return `scan-${Date.now().toString(36)}-${scanSeq}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function isRetryableError(key) {
    return !permanentKeys.has(key) && (errorCounts.get(key) || 0) <= MAX_AUTO_RETRIES;
  }

  // Unscanned rows first (DOM order), then error rows that may still be
  // retried. Permanent and already-retried errors are never picked again in
  // this page session, so they cannot make every click land on the same rows.
  function pickJobs(jobs, limit) {
    const fresh = [];
    const retry = [];
    for (const j of jobs) {
      if (inFlight.has(j.key)) continue;
      const m = marks.get(j.key);
      if (!m) {
        if (!permanentKeys.has(j.key)) fresh.push(j);
      } else if (m.state === 'error' && isRetryableError(j.key)) {
        retry.push(j);
      }
    }
    return fresh.concat(retry).slice(0, limit);
  }

  function unreadableCount(jobs) {
    let n = 0;
    for (const j of jobs) {
      const m = marks.get(j.key);
      if (m && m.state === 'error' && !isRetryableError(j.key)) n++;
    }
    return n;
  }

  function retryableErrorCount(jobs) {
    let n = 0;
    for (const j of jobs) {
      const m = marks.get(j.key);
      if (m && m.state === 'error' && isRetryableError(j.key) && !inFlight.has(j.key)) n++;
    }
    return n;
  }

  async function onScanClick() {
    // Set synchronously so a double click cannot start two scans.
    if (activeScan || invalidated) return;
    const a = adapter;
    if (!a) return;
    if (!isExtensionContextValid()) { handleInvalidated(); return; }
    const s = {
      id: newScanId(),
      ctrl: new AbortController(),
      adapter: a,
      total: 0,
      done: 0,
      counts: emptyCounts(),
      active: 0,
      kind: 'running',
      error: '',
      finished: false
    };
    activeScan = s;
    lastScan = s;
    renderScanUI();

    try {
      let jobs = safeListJobs(a);
      if (!jobs.length) { s.kind = 'nojobs'; finishScan(s); return; }

      const unknown = jobs.filter((j) => !marks.has(j.key)).map((j) => j.key);
      for (let i = 0; i < unknown.length; i += VERDICTS_CHUNK) {
        const chunk = unknown.slice(i, i + VERDICTS_CHUNK);
        chunk.forEach((k) => cacheAsked.add(k));
        try {
          await loadVerdicts(chunk);
        } catch (e) {
          if ((e && e.invalidated) || !isExtensionContextValid()) { handleInvalidated(); return; }
          // Without the bulk lookup each job's probe still hits the cache.
        }
      }
      if (s.ctrl.signal.aborted) { finishScan(s); return; }

      // The list may have re-rendered while the cache lookup ran.
      jobs = safeListJobs(a);
      lastJobs = jobs;
      if (!jobs.length) { s.kind = 'nojobs'; finishScan(s); return; }
      const picked = pickJobs(jobs, BATCH);
      if (!picked.length) { s.kind = 'alldone'; finishScan(s); return; }

      s.total = picked.length;
      renderScanUI();
      await runPool(picked, s);
      if (!s.finished) {
        if (s.kind === 'running') s.kind = 'done';
        finishScan(s);
      }
    } catch (e) {
      if (!s.finished) {
        s.kind = 'fatal';
        s.error = e?.message || String(e);
        finishScan(s);
      }
    }
  }

  async function runPool(jobs, s) {
    const queue = jobs.slice();
    const worker = async () => {
      while (queue.length && !s.ctrl.signal.aborted) {
        const job = queue.shift();
        try { await runJob(job, s); } catch (_) { /* contained per job */ }
      }
    };
    const n = Math.min(CONCURRENCY, queue.length);
    const workers = [];
    for (let i = 0; i < n; i++) workers.push(worker());
    await Promise.all(workers);
  }

  function failScan(s, message) {
    if (s.finished) return;
    s.kind = 'fatal';
    s.error = message || 'Screening stopped.';
    try { s.ctrl.abort(); } catch (_) { /* ignore */ }
    sendAndForget({ type: 'CANCEL_SCAN', scanId: s.id });
    finishScan(s);
  }

  async function runJob(job, s) {
    const key = job.key;
    inFlight.add(key);
    s.active++;
    setMark(key, { state: 'pending', reason: '' });
    const jobCtrl = new AbortController();
    const onAbort = () => jobCtrl.abort();
    s.ctrl.signal.addEventListener('abort', onAbort, { once: true });
    let settled = false;
    const finish = (mark, countAs) => {
      settled = true;
      setMark(key, mark);
      if (countAs) { s.counts[countAs]++; s.done++; }
    };
    // Applied even after Stop: a verdict that arrived is already paid for.
    const applyVerdict = (resp) => {
      if (!resp || !resp.success || !resp.verdict) return false;
      if (Number.isFinite(resp.tokens) && resp.tokens > 0) {
        s.tokenSum = (s.tokenSum || 0) + resp.tokens;
        s.tokenJobs = (s.tokenJobs || 0) + 1;
      }
      const mark = normalizeVerdict(resp.verdict);
      finish(mark, mark.state);
      return true;
    };
    const base = {
      type: 'SCREEN_JD',
      key,
      title: String(job.title || ''),
      company: String(job.company || ''),
      url: String(job.url || ''),
      scanId: s.id
    };
    try {
      // The cache and the title prefilter can answer without the description.
      let probe = null;
      try {
        probe = await sendMessageP({ ...base, probe: true }, PROBE_TIMEOUT_MS);
      } catch (e) {
        if ((e && e.invalidated) || !isExtensionContextValid()) throw e;
        // A failed probe only costs the shortcut; the full check still runs.
      }
      if (applyVerdict(probe)) return;
      if (probe && probe.success === false && probe.fatal) {
        finish(null);
        failScan(s, probe.error);
        return;
      }
      if (s.ctrl.signal.aborted) { finish(null); return; }

      let text;
      try {
        text = await withTimeout(
          Promise.resolve().then(() => s.adapter.fetchJd(job, { signal: jobCtrl.signal })),
          FETCH_TIMEOUT_MS,
          () => jobCtrl.abort(),
          `Description fetch timed out after ${FETCH_TIMEOUT_MS / 1000}s`
        );
      } catch (e) {
        // Stopped or aborted by a fatal error: leave the row unscanned.
        if (s.ctrl.signal.aborted && !(e && e.invalidated)) { finish(null); return; }
        throw e;
      }
      text = typeof text === 'string' ? text.trim() : '';
      if (!text) throw new Error('Empty job description');
      if (s.ctrl.signal.aborted) { finish(null); return; }

      const resp = await sendMessageP({ ...base, text, deadlineMs: SCREEN_DEADLINE_MS }, SCREEN_TIMEOUT_MS);
      if (applyVerdict(resp)) return;
      if (resp && resp.fatal) {
        finish(null);
        failScan(s, resp.error);
        return;
      }
      // Dropped from the pacer by CANCEL_SCAN (this scan's Stop, or another
      // scan that shared the same call): leave the row unscanned.
      if (s.ctrl.signal.aborted || (resp && resp.cancelled)) { finish(null); return; }
      const err = new Error(resp?.error || 'Screening failed');
      err.permanent = Boolean(resp && resp.permanent);
      throw err;
    } catch (e) {
      if ((e && e.invalidated) || !isExtensionContextValid()) {
        finish(null);
        handleInvalidated();
        return;
      }
      const msg = (e && e.message) || String(e) || 'Failed';
      const permanent = Boolean(e && e.permanent);
      if (permanent) permanentKeys.add(key);
      errorCounts.set(key, (errorCounts.get(key) || 0) + 1);
      finish({ state: 'error', reason: msg.slice(0, 200), permanent }, 'error');
    } finally {
      if (!settled) setMark(key, null);
      inFlight.delete(key);
      s.active--;
      s.ctrl.signal.removeEventListener('abort', onAbort);
      renderScanUI();
    }
  }

  function finishScan(s) {
    if (s.finished) return;
    s.finished = true;
    if (activeScan === s) activeScan = null;
    if (!checkPending) clearWait();
    renderScanUI();
  }

  function onStopClick() {
    const s = activeScan;
    if (!s || s.finished) return;
    s.kind = 'stopped';
    try { s.ctrl.abort(); } catch (_) { /* ignore */ }
    // Lets the worker drop this scan's requests still queued in its pacer.
    sendAndForget({ type: 'CANCEL_SCAN', scanId: s.id });
    finishScan(s);
  }

  function onOnlyApplyChange(e) {
    showOnlyApply = Boolean(e.target.checked);
    storageSet({ [ONLY_APPLY_KEY]: showOnlyApply });
    updateOnlyApplyAttr();
  }

  function startWait(waitMs, reason) {
    const ms = Number(waitMs);
    if (!Number.isFinite(ms) || ms <= 0) return;
    // Nothing on this tab is waiting on the worker: a stray notice.
    if (!activeScan && !checkPending) return;
    waitUntil = Math.max(waitUntil, Date.now() + ms);
    waitReason = typeof reason === 'string' ? reason : '';
    if (!waitTimer) {
      waitTimer = setInterval(() => {
        if (Date.now() >= waitUntil) clearWait();
        renderWait();
      }, 1000);
    }
    renderWait();
  }

  function clearWait() {
    waitUntil = 0;
    waitReason = '';
    if (waitTimer) { clearInterval(waitTimer); waitTimer = null; }
  }

  function countsLine(c) {
    let t = `${c.apply} ✓ ${c.skip} ✗ ${c.unsure} ?`;
    if (c.error) t += ` ${c.error} !`;
    return t;
  }

  function summaryFor(s) {
    if (!s) return { text: '', tone: '' };
    if (s.kind === 'invalid') return { text: RELOADED_MSG, tone: 'error' };
    if (s.kind === 'nojobs') return { text: 'No jobs found yet — wait for the list to load or scroll.', tone: '' };
    const unreadable = unreadableCount(lastJobs);
    const allChecked = 'All jobs on this page are checked'
      + (unreadable ? ` (${unreadable} couldn't be read)` : '')
      + ' — scroll for more or go to the next page.';
    if (s.kind === 'alldone') return { text: allChecked, tone: '' };
    if (s.kind === 'fatal') {
      const done = s.done ? `\n${countsLine(s.counts)}` : '';
      return { text: `${s.error || 'Scan stopped.'}${done}`, tone: 'error' };
    }
    const head = s.kind === 'stopped' ? 'Stopped' : 'Done';
    let text = `${head}: ${countsLine(s.counts)}`;
    if (s.tokenJobs) {
      const avg = s.tokenSum / s.tokenJobs;
      text += ` · ~${avg >= 1000 ? (avg / 1000).toFixed(1) + 'K' : Math.round(avg)} tokens/job`;
    }
    const fresh = lastJobs.some((j) => !marks.has(j.key) && !inFlight.has(j.key) && !permanentKeys.has(j.key));
    const retryable = retryableErrorCount(lastJobs);
    if (lastJobs.length && !fresh && !retryable) text += `\n${allChecked}`;
    else if (!fresh && retryable) text += `\n${retryable} couldn't be read — scan again to retry once.`;
    return { text, tone: '' };
  }

  function renderScanSection() {
    if (!isOverlayVisible()) return;
    const section = $('.jf-scan');
    if (!section) return;
    setHidden(section, !adapter && !activeScan);
    if (section.hasAttribute('hidden')) return;

    const c = pageCounts(lastJobs);
    const label = String((activeScan?.adapter || adapter)?.label || 'Job').replace(/\s+list$/i, '');
    setText($('.jf-scan-head'), `${label} list · ${lastJobs.length} jobs on page · ✓${c.apply} ✗${c.skip} ?${c.unsure}`);

    const scanBtn = $('[data-action="scan"]');
    const stopBtn = $('[data-action="stop"]');
    const status = $('.jf-scan-status');
    const s = activeScan;
    if (s) {
      scanBtn.disabled = true;
      setText(scanBtn, s.total ? `Scanning ${s.done}/${s.total}…` : 'Scanning…');
      setHidden(stopBtn, false);
      stopBtn.disabled = false;
      const progress = s.total
        ? `${countsLine(s.counts)} · ${s.active} in progress`
        : 'Reading saved verdicts…';
      setText(status, progress);
      status.removeAttribute('data-tone');
      setHidden(status, false);
    } else {
      scanBtn.disabled = invalidated;
      setText(scanBtn, `Scan next ${BATCH}`);
      setHidden(stopBtn, true);
      const sum = summaryFor(lastScan);
      setText(status, sum.text);
      if (sum.tone) status.setAttribute('data-tone', sum.tone);
      else status.removeAttribute('data-tone');
      setHidden(status, !sum.text);
    }

    const toggle = $('.jf-only-apply');
    if (toggle && toggle.checked !== showOnlyApply) toggle.checked = showOnlyApply;
  }

  function renderScanUI() {
    renderScanSection();
    renderWait();
  }

  function waitText(secs) {
    if (waitReason === 'rate_limited') return `Gemini asked us to slow down — waiting ${secs}s`;
    const why = WAIT_REASONS[waitReason];
    return why ? `Waiting for rate limit (${why})… ${secs}s` : `Waiting for rate limit… ${secs}s`;
  }

  // The same pacing wait is shown under the scan progress and under a pending
  // Check this JD, whichever is running.
  function renderWait() {
    if (!isOverlayVisible()) return;
    const secs = waitUntil ? Math.ceil((waitUntil - Date.now()) / 1000) : 0;
    const text = secs > 0 ? waitText(secs) : '';
    const scanWait = $('.jf-scan-wait');
    if (scanWait) {
      setText(scanWait, activeScan ? text : '');
      setHidden(scanWait, !(text && activeScan));
    }
    const checkWait = resultEl && resultEl.querySelector('.jf-check-wait');
    if (checkWait) {
      setText(checkWait, checkPending ? text : '');
      setHidden(checkWait, !(text && checkPending));
    }
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return false;
      if (msg.type === 'TOGGLE') {
        toggleOverlay();
        // Respond synchronously so the sender's awaited promise resolves with
        // { ok: true } instead of rejecting on port-closed in MV3 — preventing
        // background.js from interpreting "no response" as "no receiver" and
        // re-injecting + sending a second TOGGLE that cancels the first.
        try { sendResponse({ ok: true }); } catch (_) { /* sender already gone */ }
        return false;
      }
      if (msg.type === 'SCAN_WAIT') {
        startWait(msg.waitMs, msg.reason);
        try { sendResponse({ ok: true }); } catch (_) { /* ignore */ }
        return false;
      }
      return false;
    });
  } catch (_) { /* context already gone */ }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes) return;
      const onlyApply = changes[ONLY_APPLY_KEY];
      const resetVerdicts = changes.candidateProfile || changes.jfVerdictsClearedAt;
      if (!onlyApply && !resetVerdicts) return;
      if (invalidated) return;
      if (onlyApply) {
        showOnlyApply = Boolean(onlyApply.newValue);
        updateOnlyApplyAttr();
        renderScanUI();
      }
      // Saved verdicts are tied to the profile; drop what we hold and re-read.
      // Error marks stay: they are not verdicts, and the per-session retry
      // bookkeeping for them must survive.
      if (resetVerdicts) {
        for (const [k, m] of marks) {
          if (m.state !== 'pending' && m.state !== 'error') marks.delete(k);
        }
        cacheAsked.clear();
        scheduleRefresh(true);
      }
    });
  } catch (_) { /* context already gone */ }

  // Build the overlay hidden; visibility is per-tab and only flips when the user
  // clicks the toolbar icon (which fires a TOGGLE message to this tab).
  createOverlay();

  storageGet([ONLY_APPLY_KEY], (items) => {
    showOnlyApply = Boolean(items[ONLY_APPLY_KEY]);
    updateOnlyApplyAttr();
    renderScanUI();
  });

  // Adapters that load job ids asynchronously announce new data with this
  // event, which may not coincide with a DOM mutation.
  // Marks cached jobs on list pages even while the overlay stays hidden. SPA
  // navigation never changes the hostname, so the gate is decided once here
  // and checkUrl re-checks it on every URL change within these hosts.
  if (isScanHost()) {
    document.addEventListener('jf:jobs-changed', () => {
      checkUrl(false, true);
      scheduleRefresh(true);
    });
    checkUrl(true);
    urlPollTimer = setInterval(() => {
      if (!isExtensionContextValid()) { handleInvalidated(); return; }
      checkUrl(false, true);
    }, URL_POLL_MS);
  }
})();
