// GitHub README job lists (SimplifyJobs and similar repos). Each table row is
// one job; descriptions come from the Simplify posting page when the row links
// one, else from the public Greenhouse / Lever / Ashby APIs behind the apply
// link.

(() => {
  if (!globalThis.JFSites) return;
  const { fetchViaBackground, htmlToText, normalizeText, composeJd, permanentError } = globalThis.JFSites.util;

  const BODY_CAP = 12000;
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const SIMPLIFY_POST_RE = /^https?:\/\/(?:www\.)?simplify\.jobs\/p\/([0-9a-f-]{36})/i;
  const EMOJI_RE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u{FE0F}\u{200D}\u{20E3}]/gu;
  const CONTINUE_MARK = '↳';
  // Per source, so Simplify plus one ATS fallback fit the caller's 30s budget.
  const SOURCE_TIMEOUT_MS = 10000;
  const ASHBY_TTL_MS = 60000;

  // Legend markers used by SimplifyJobs-style lists in the Role/Company cells.
  const FLAGS = [
    ['🛂', 'Does NOT offer sponsorship'],
    ['🇺🇸', 'Requires U.S. Citizenship'],
    ['🎓', 'Advanced degree required (Master\'s, PhD, MBA)']
  ];

  const RESERVED_OWNERS = new Set([
    'settings', 'orgs', 'organizations', 'notifications', 'explore', 'marketplace', 'topics',
    'search', 'login', 'logout', 'signup', 'sponsors', 'features', 'pricing', 'about', 'collections',
    'trending', 'new', 'codespaces', 'pulls', 'issues', 'apps', 'enterprise', 'site', 'security'
  ]);

  // Parsed row data, keyed by <tr>. Rows never change once rendered, and the
  // cache keeps our own badge (appended into the Role cell) out of the title.
  const rowCache = new WeakMap();
  // Column layout per table, keyed by <table>.
  const tableCache = new WeakMap();

  function stripEmoji(s) {
    return String(s || '').replace(EMOJI_RE, '').replace(/\s+/g, ' ').trim();
  }

  // Cell text without anything this extension injected.
  function cellText(td, { joinLines = ' ' } = {}) {
    if (!td) return '';
    const clone = td.cloneNode(true);
    clone.querySelectorAll('[class^="jf-"], [class*=" jf-"], [data-jf-badge], summary').forEach((n) => n.remove());
    clone.querySelectorAll('br').forEach((n) => n.replaceWith(joinLines));
    return clone.textContent.replace(/[ \t\r\n]+/g, ' ').replace(/\s*([,;])(?:\s*[,;])+/g, '$1').replace(/\s+([,;])/g, '$1').replace(/^[\s,;]+|[\s,;]+$/g, '').trim();
  }

  function headerCells(table) {
    const head = table.tHead && table.tHead.rows[0];
    const row = head || table.rows[0];
    return row ? [...row.cells].map((c) => c.textContent.trim().toLowerCase()) : [];
  }

  // Column indexes by header name, or null when the table is not a job list.
  function tableLayout(table) {
    if (tableCache.has(table)) return tableCache.get(table);
    const heads = headerCells(table);
    const find = (re) => heads.findIndex((h) => re.test(h));
    const company = find(/company|employer/);
    const role = find(/role|position|title/);
    let layout = null;
    if (company >= 0 && role >= 0) {
      layout = {
        company,
        role,
        location: find(/location/),
        apply: find(/appl|link|posting|apply/),
        salary: find(/salary|pay|compensation/),
        headerInBody: !table.tHead
      };
    }
    tableCache.set(table, layout);
    return layout;
  }

  function jobTables() {
    const tables = document.querySelectorAll('.markdown-body table');
    const out = [];
    for (const t of tables) {
      if (tableLayout(t)) out.push(t);
    }
    return out;
  }

  // Drops tracking params so the same job always gets the same key.
  function cleanUrl(href) {
    try {
      const u = new URL(href, location.href);
      for (const k of [...u.searchParams.keys()]) {
        if (/^utm_/i.test(k) || /^(ref|gh_src|source|src)$/i.test(k)) u.searchParams.delete(k);
      }
      u.hash = '';
      return u.toString();
    } catch (_) {
      return '';
    }
  }

  function normalizeForKey(href) {
    const clean = cleanUrl(href);
    if (!clean) return '';
    try {
      const u = new URL(clean);
      u.hostname = u.hostname.toLowerCase();
      u.searchParams.delete('embed');
      let path = u.pathname.replace(/\/(application|apply)\/?$/i, '').replace(/\/+$/, '');
      if (!path) path = '/';
      return `${u.hostname}${path}${u.search}`;
    } catch (_) {
      return clean;
    }
  }

  // Company of a row as written: '' when the row continues the previous one.
  function rowCompany(cell) {
    const raw = cell ? cell.textContent || '' : '';
    const text = stripEmoji(cellText(cell));
    const isContinuation = text === CONTINUE_MARK || (!text && raw.includes(CONTINUE_MARK));
    return { isContinuation, company: isContinuation ? '' : text.replace(CONTINUE_MARK, '').trim() };
  }

  // Returns null for rows without a usable job (closed, header, malformed);
  // those still carry the company so later continuation rows resolve.
  function parseRow(tr, layout) {
    const cells = tr.cells;
    if (!cells || cells.length < 2) return null;
    const companyCell = cells[layout.company];
    const roleCell = cells[layout.role];
    const co = rowCompany(companyCell);
    const skip = { skip: true, ...co };
    if (!roleCell) return skip;

    let simplifyUrl = '';
    let simplifyId = '';
    for (const a of tr.querySelectorAll('a[href*="simplify.jobs/p/"]')) {
      const m = a.href.match(SIMPLIFY_POST_RE);
      if (m) { simplifyId = m[1].toLowerCase(); simplifyUrl = `https://simplify.jobs/p/${simplifyId}`; break; }
    }

    // Apply link: first non-Simplify link in the apply column, else in the role cell.
    let applyUrl = '';
    const candidates = [];
    if (layout.apply >= 0 && cells[layout.apply]) candidates.push(...cells[layout.apply].querySelectorAll('a[href]'));
    candidates.push(...roleCell.querySelectorAll('a[href]'));
    for (const a of candidates) {
      const href = a.getAttribute('href') || '';
      if (!/^https?:/i.test(a.href) || SIMPLIFY_POST_RE.test(a.href) || href.startsWith('#')) continue;
      applyUrl = cleanUrl(a.href);
      if (applyUrl) break;
    }
    if (!applyUrl && !simplifyUrl) return skip;

    const rawRole = roleCell.textContent || '';
    const rawCompany = companyCell ? companyCell.textContent || '' : '';
    const flags = FLAGS.filter(([mark]) => rawRole.includes(mark) || rawCompany.includes(mark)).map(([, label]) => label);
    const title = stripEmoji(cellText(roleCell));
    if (!title) return skip;

    const id = simplifyId ? `simplify-${simplifyId}` : normalizeForKey(applyUrl);
    if (!id) return skip;

    return {
      id,
      title,
      company: co.company,
      isContinuation: co.isContinuation,
      location: layout.location >= 0 ? stripEmoji(cellText(cells[layout.location], { joinLines: '; ' })) : '',
      salary: layout.salary >= 0 ? stripEmoji(cellText(cells[layout.salary])) : '',
      flags,
      simplifyId,
      simplifyUrl,
      applyUrl,
      roleCell
    };
  }

  function listJobs() {
    const jobs = [];
    const seen = new Set();
    for (const table of jobTables()) {
      const layout = tableLayout(table);
      let lastCompany = '';
      const rows = table.tBodies.length ? [...table.tBodies].flatMap((b) => [...b.rows]) : [...table.rows];
      for (const tr of rows) {
        if (layout.headerInBody && tr === table.rows[0]) continue;
        let row = rowCache.get(tr);
        if (row === undefined) {
          try { row = parseRow(tr, layout); } catch (_) { row = null; }
          rowCache.set(tr, row);
        }
        if (!row) continue;
        const company = row.isContinuation ? lastCompany : row.company;
        if (!row.isContinuation && row.company) lastCompany = row.company;
        if (row.skip) continue;
        const key = `github:${row.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        jobs.push({
          key,
          id: row.id,
          title: row.title,
          company,
          location: row.location,
          url: row.applyUrl || row.simplifyUrl,
          el: tr,
          markHost: row.roleCell,
          simplifyId: row.simplifyId,
          simplifyUrl: row.simplifyUrl,
          applyUrl: row.applyUrl,
          salary: row.salary,
          flags: row.flags
        });
      }
    }
    return jobs;
  }

  function matches(url) {
    if (!url || url.hostname !== 'github.com') return false;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2 || RESERVED_OWNERS.has(parts[0].toLowerCase())) return false;
    // Repo root, a tree view, or a rendered markdown blob.
    if (parts.length > 2) {
      const view = parts[2];
      if (view === 'blob') {
        if (!/\.(md|markdown)$/i.test(parts[parts.length - 1])) return false;
      } else if (view !== 'tree') {
        return false;
      }
    }
    return jobTables().length > 0;
  }

  // ---------- description sources ----------

  function checkAbort(signal) {
    if (signal && signal.aborted) throw new Error('Cancelled');
  }

  // A 404/410 from a posting API means the job (or board) was taken down.
  function goneOr(e) {
    const m = /HTTP (404|410) from (\S+)/.exec(e?.message || '');
    return m ? permanentError(`Posting removed (HTTP ${m[1]} from ${m[2]})`) : e;
  }

  function remote(url, signal, timeoutMs = SOURCE_TIMEOUT_MS) {
    return fetchViaBackground(url, { timeoutMs, signal }).catch((e) => { throw goneOr(e); });
  }

  function capBody(s) {
    const t = normalizeText(s);
    return t.length > BODY_CAP ? `${t.slice(0, BODY_CAP)}…` : t;
  }

  // The shared JD condenser (condense.js). Looked up per call; when it is
  // missing the sources send their trimmed full text, as before.
  function condenser() {
    const c = globalThis.JFCondense;
    return c && typeof c.signalSentences === 'function' && typeof c.condenseJd === 'function' ? c : null;
  }

  // Entities left over after one decode pass, e.g. "&#xa;&#xa;" in bodies
  // that were escaped twice upstream.
  const NAMED_ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…', bull: '•' };
  function decodeStray(s) {
    return String(s || '')
      .replace(/&#x([0-9a-f]{1,6});/gi, (m, h) => codePoint(parseInt(h, 16), m))
      .replace(/&#(\d{1,7});/g, (m, d) => codePoint(parseInt(d, 10), m))
      .replace(/&([a-z]+);/gi, (m, n) => NAMED_ENTITIES[n.toLowerCase()] ?? m);
  }

  function codePoint(n, fallback) {
    if (n === 10 || n === 13) return '\n';
    try { return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : fallback; } catch (_) { return fallback; }
  }

  function cleanText(s) {
    const c = condenser();
    const t = decodeStray(normalizeText(s));
    return normalizeText(c && typeof c.normalizeBullets === 'function' ? c.normalizeBullets(t) : t);
  }

  // HTML → text with a line break before every block tag, so text that sits
  // right before a block ("Lexington, MA<p>The Opportunity") is not glued on.
  function blockText(html) {
    const spaced = String(html || '').replace(/<(?=\/?(?:p|div|li|ul|ol|h[1-6]|tr|table|section|br|hr)\b)/gi, '\n<');
    return cleanText(htmlToText(spaced));
  }

  function itemTexts(items) {
    return (Array.isArray(items) ? items : [])
      .map((x) => (typeof x === 'string' ? x : (x && (x.text || x.name || x.title)) || ''))
      .map((x) => decodeStray(normalizeText(x)).replace(/\s*\n\s*/g, ' ').replace(/^[-•*]\s+/, '').trim())
      .filter(Boolean);
  }

  function bulletList(label, items) {
    const list = itemTexts(items);
    return list.length ? `${label}:\n${list.map((x) => `- ${x}`).join('\n')}` : '';
  }

  // Lowercased words only, for duplicate checks across differently punctuated copies.
  function normKey(s) {
    return String(s || '').toLowerCase().replace(/[‘’`]/g, "'").replace(/[^a-z0-9+$%']+/g, ' ').trim();
  }

  function tokenSet(s) {
    return new Set(normKey(s).split(' ').filter((w) => w.length > 2));
  }

  function nearDuplicate(a, b) {
    const ta = tokenSet(a);
    const tb = tokenSet(b);
    if (!ta.size || !tb.size) return false;
    let both = 0;
    for (const w of ta) if (tb.has(w)) both++;
    return both / (ta.size + tb.size - both) >= 0.6;
  }

  function isSignal(c, s) {
    try { return Boolean(c) && c.signalSentences(s, { maxChars: 100000 }).length > 0; } catch (_) { return false; }
  }

  // First items up to the limits; items carrying an eligibility signal are
  // always kept, whatever the limits.
  function capItems(c, items, maxItems, maxChars) {
    const out = [];
    let used = 0;
    for (const x of items) {
      if ((out.length < maxItems && used + x.length <= maxChars) || isSignal(c, x)) {
        out.push(x);
        used += x.length;
      }
    }
    return out;
  }

  function decodeEntities(s) {
    try {
      const doc = new DOMParser().parseFromString(String(s || ''), 'text/html');
      return doc.documentElement ? doc.documentElement.textContent : '';
    } catch (_) {
      return decodeStray(s);
    }
  }

  function rowExtra(job) {
    const lines = [];
    if (Array.isArray(job.flags) && job.flags.length) lines.push(`List notes: ${job.flags.join('; ')}`);
    if (job.salary) lines.push(`Salary (list): ${job.salary}`);
    return lines;
  }

  // Summary fields Simplify renders server-side: the chip row under the title
  // (type/season, location, pay, work mode) and the "Requirements at a Glance"
  // definition list (level, education, work authorization, clearance).
  function simplifyRenderedFacts(html) {
    const out = { chips: [], glance: [] };
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const group = doc.querySelector('[aria-label="Job details"]');
      if (group) {
        const seen = new Set();
        group.querySelectorAll('[title]').forEach((n) => {
          const t = normalizeText(n.getAttribute('title'));
          if (t && !seen.has(t)) { seen.add(t); out.chips.push(t); }
        });
      }
      const h = [...doc.querySelectorAll('h2, h3, h4')].find((n) => /requirements at a glance/i.test(n.textContent));
      const section = h && (h.closest('section') || h.parentElement);
      if (section) {
        section.querySelectorAll('dl > div, dl').forEach((pair) => {
          const dt = pair.querySelector(':scope > dt');
          const dd = pair.querySelector(':scope > dd');
          if (!dt || !dd) return;
          const k = normalizeText(dt.textContent);
          const vals = [...dd.querySelectorAll('span')].filter((s) => !s.querySelector('span')).map((s) => normalizeText(s.textContent)).filter(Boolean);
          const v = vals.length ? [...new Set(vals)].join(', ') : normalizeText(dd.textContent);
          if (k && v) out.glance.push(`${k}: ${v}`);
        });
      }
    } catch (_) { /* rendered facts are optional */ }
    return out;
  }


  // The README row title when Simplify's drops a suffix the row keeps
  // ("Software Engineer New Grad - Defense").
  function pickTitle(rowTitle, postingTitle) {
    const row = normalizeText(rowTitle);
    const post = normalizeText(postingTitle);
    if (!post) return row;
    if (row && row.length > post.length && normKey(row).includes(normKey(post))) return row;
    return post;
  }

  // The location chip repeats the Location line ("Seattle, WA, USA +2").
  function isLocationChip(chip, locs) {
    const k = normKey(chip.replace(/\s*\+\d+\s*$/, ''));
    return Boolean(k) && locs.some((l) => normKey(l) === k);
  }

  async function fromSimplify(job, signal) {
    const url = `https://simplify.jobs/p/${job.simplifyId}`;
    const html = await remote(url, signal);
    checkAbort(signal);
    const m = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) throw new Error('Simplify page had no posting data');
    let jp;
    try { jp = JSON.parse(m[1])?.props?.pageProps?.jobPosting; } catch (_) { jp = null; }
    if (!jp) throw new Error('Simplify posting data missing');
    return composeSimplify(job, jp, simplifyRenderedFacts(html));
  }

  // Sends Simplify's structured fields plus only the eligibility sentences of
  // the full posting; the body itself is mostly company, benefits and legal
  // text plus a second copy of the requirements.
  function composeSimplify(job, jp, facts) {
    const c = condenser();
    const locs = (Array.isArray(jp.locations) ? jp.locations : []).map((l) => l && l.value).filter(Boolean);
    const location = locs.length ? locs.join('; ') : job.location;

    const extra = [];
    const chips = facts.chips.filter((x) => !isLocationChip(x, locs.length ? locs : [job.location || '']));
    if (chips.length) extra.push(`Job details: ${chips.join(' | ')}`);
    // Glance rows are Simplify's own inferences, so they are labelled as such.
    const summary = [...facts.glance];
    if (!facts.glance.some((l) => /^work authorization/i.test(l))) {
      if (jp.sponsors_h1b === false) summary.push('H-1B sponsorship: No');
      else if (jp.sponsors_h1b === true) summary.push('H-1B sponsorship: Yes');
    }
    if (summary.length) extra.push(`Simplify summary: ${summary.join(' | ')}`);
    if (jp.additional_location_info) extra.push(`Work location notes: ${cleanText(jp.additional_location_info).replace(/\s*\n\s*/g, ' ')}`);
    const authCountries = Array.isArray(jp.resolved_work_authorization_countries) ? jp.resolved_work_authorization_countries.filter(Boolean) : [];
    // ["US"] is Simplify's default for nearly every posting, so only other values say anything.
    if (authCountries.length && !(authCountries.length === 1 && authCountries[0] === 'US')) {
      extra.push(`Work authorization countries: ${authCountries.join(', ')}`);
    }
    if (jp.active === false) extra.push('Posting status: inactive');
    extra.push(...rowExtra(job));
    const skills = [...new Set(itemTexts(jp.skills))];
    if (skills.length) extra.push(`Skills: ${skills.join(', ')}`);
    const functions = [...new Set(itemTexts(jp.functions))];
    if (functions.length) extra.push(`Function: ${functions.join(', ')}`);

    const description = blockText(jp.description || '');
    const reqs = itemTexts(jp.requirements);
    const resp = itemTexts(jp.responsibilities);
    const desired = itemTexts(jp.desirable);
    let parts = null;
    if (c) {
      try { parts = condensedParts(c, description, reqs, resp, desired); } catch (_) { parts = null; }
    }
    // No condenser (or it failed): the structured lists plus the capped full posting.
    if (!parts) {
      parts = [bulletList('Requirements', reqs), bulletList('Responsibilities', resp), bulletList('Preferred', desired)];
      if (description) parts.push(`Full posting:\n${description}`);
    }

    const body = parts.filter(Boolean).join('\n\n');
    if (!body) throw permanentError('Simplify posting has no description');
    return composeJd({
      title: pickTitle(job.title, jp.title || jp.job?.title),
      company: jp.job?.company?.name || job.company,
      location,
      extra: extra.join('\n'),
      body: capBody(body)
    });
  }

  function condensedParts(c, description, reqs, resp, desired) {
    const reqKeys = reqs.map(normKey);
    const desiredNew = desired.filter((d) => {
      const k = normKey(d);
      if (reqKeys.some((r) => r === k || r.includes(k))) return false;
      return isSignal(c, d) || !reqs.some((r) => nearDuplicate(d, r));
    });
    const parts = [
      bulletList('Requirements', capItems(c, reqs, 12, 1800)),
      bulletList('Responsibilities', capItems(c, resp, 8, 900)),
      bulletList('Preferred', capItems(c, desiredNew, 5, 500))
    ];
    // Thin structured requirements: the condensed posting stands in.
    const thin = reqs.length < 3 || reqs.join(' ').length < 300 || description.length < 800;
    if (thin && description) parts.push(`Posting (condensed):\n${c.condenseJd(description, { maxChars: 3000 })}`);
    const sent = normKey(parts.join('\n'));
    const signals = c.signalSentences(description, { maxChars: 4000 }).filter((s) => !sent.includes(normKey(s)));
    if (signals.length) parts.push(`From the posting:\n${signals.map((s) => `- ${s}`).join('\n')}`);
    return parts;
  }

  // EU-hosted boards (job-boards.eu / boards.eu) are served by the EU API.
  function greenhouseRef(u) {
    const host = u.hostname.toLowerCase();
    if (!/(^|\.)greenhouse\.io$/.test(host)) return null;
    const api = /(^|\.)eu\.greenhouse\.io$/.test(host) ? 'https://boards-api.eu.greenhouse.io' : 'https://boards-api.greenhouse.io';
    const m = u.pathname.match(/^\/([^/]+)\/jobs\/(\d+)/);
    if (m && m[1] !== 'embed') return { api, board: m[1], id: m[2] };
    const forBoard = u.searchParams.get('for');
    const token = u.searchParams.get('token');
    if (forBoard && /^\d+$/.test(token || '')) return { api, board: forBoard, id: token };
    // "embed/job_app?token=<id>" without "for=": the board name is only in a
    // redirect this extension cannot follow, so the row has no API source.
    if (/^\d+$/.test(token || '') || (m && m[1] === 'embed')) return { api, board: '', id: token || '' };
    return null;
  }

  // Greenhouse custom fields worth a line; the rest is internal (hiring
  // manager, sorting keys, opening ids).
  const GH_META_RE = /employment type|time type|job type|pay|salary|compensation|clearance|citizen|visa|sponsor|authori[sz]|remote|workplace|location type/i;

  function metaValue(v) {
    if (v == null) return '';
    if (Array.isArray(v)) return v.map(metaValue).filter(Boolean).join(', ');
    if (typeof v === 'object') {
      if (v.min_value == null && v.max_value == null) return '';
      return `${v.min_value ?? ''}-${v.max_value ?? ''} ${v.unit || ''}`.trim();
    }
    return normalizeText(String(v)).replace(/\s*\n\s*/g, ' ');
  }

  // Greenhouse wraps a job in board-wide blocks: a company intro, a pay
  // transparency box and a closing block of About / EEO / benefits / privacy
  // text. With the condenser loaded, the intro and closing are dropped after
  // their eligibility sentences are rescued (some boards put ITAR or pay
  // text there) and the pay box is cut down to its range.
  function greenhouseParts(content) {
    const html = decodeEntities(content);
    const c = condenser();
    let doc = null;
    try { doc = new DOMParser().parseFromString(html, 'text/html'); } catch (_) { doc = null; }
    if (!doc || !doc.body) return { body: blockText(html), pay: '', rescued: [] };
    doc.querySelectorAll('img, script, style, noscript').forEach((n) => n.remove());
    if (!c) return { body: blockText(doc.body.innerHTML), pay: '', rescued: [] };
    const pay = [];
    const rescued = [];
    const rescue = (n) => {
      try { rescued.push(...c.signalSentences(blockText(n.innerHTML), { maxChars: 4000 })); } catch (_) { /* optional */ }
    };
    doc.querySelectorAll('.content-pay-transparency').forEach((n) => {
      const ranges = [...n.querySelectorAll('.pay-range')].map((r) => {
        const range = normalizeText(r.textContent).replace(/\s+/g, ' ');
        const title = r.parentElement && r.parentElement.querySelector('.title');
        const label = title ? normalizeText(title.textContent).replace(/\s+/g, ' ') : '';
        return range ? (label ? `${label}: ${range}` : range) : '';
      }).filter(Boolean);
      if (!ranges.length) return;
      pay.push(...ranges);
      rescue(n);
      n.remove();
    });
    doc.querySelectorAll('.content-intro, .content-conclusion').forEach((n) => {
      rescue(n);
      n.remove();
    });
    return { body: blockText(doc.body.innerHTML), pay: pay.join('; '), rescued };
  }

  async function fromGreenhouse(job, ref, signal) {
    if (!ref.board) throw permanentError('Greenhouse link has no board name, so the posting cannot be fetched');
    const text = await remote(`${ref.api}/v1/boards/${encodeURIComponent(ref.board)}/jobs/${ref.id}?content=true`, signal);
    checkAbort(signal);
    const g = JSON.parse(text);
    const { body: main, pay, rescued } = greenhouseParts(g.content);
    const key = normKey(`${main}\n${pay}`);
    const extraSignals = [...new Set(rescued)].filter((s) => !key.includes(normKey(s)));
    const body = [main, extraSignals.length ? `From the rest of the posting:\n${extraSignals.map((s) => `- ${s}`).join('\n')}` : '']
      .filter(Boolean).join('\n\n');
    if (!main && !extraSignals.length) throw permanentError('Greenhouse posting has no description');
    const extra = [];
    const depts = (g.departments || []).map((d) => d && d.name).filter(Boolean);
    if (depts.length) extra.push(`Department: ${depts.join(', ')}`);
    for (const md of Array.isArray(g.metadata) ? g.metadata : []) {
      const name = normalizeText(md && md.name);
      const value = metaValue(md && md.value);
      if (name && value && GH_META_RE.test(name)) extra.push(`${name}: ${value}`);
    }
    if (pay) extra.push(`Pay range: ${pay}`);
    extra.push(...rowExtra(job));
    return composeJd({
      title: g.title || job.title,
      company: g.company_name || job.company,
      location: g.location?.name || job.location,
      extra: extra.join('\n'),
      body: capBody(body)
    });
  }

  function leverRef(u) {
    const host = u.hostname.toLowerCase();
    let api;
    if (host === 'jobs.lever.co') api = 'https://api.lever.co';
    else if (host === 'jobs.eu.lever.co') api = 'https://api.eu.lever.co';
    else return null;
    const m = u.pathname.match(/^\/([^/]+)\/([0-9a-f-]{36})/i);
    return m ? { api, company: m[1], id: m[2] } : null;
  }

  async function fromLever(job, ref, signal) {
    const text = await remote(`${ref.api}/v0/postings/${encodeURIComponent(ref.company)}/${ref.id}`, signal);
    checkAbort(signal);
    const p = JSON.parse(text);
    const lists = (p.lists || []).map((l) => {
      const items = blockText(l.content || '');
      return items ? `${normalizeText(l.text)}:\n${items}` : '';
    });
    // The *Plain fields glue each heading onto the next sentence
    // ("Job DescriptionThe team..."), so the HTML versions are used.
    const description = p.description ? blockText(p.description) : normalizeText(p.descriptionPlain);
    const additional = p.additional ? blockText(p.additional) : normalizeText(p.additionalPlain);
    const body = [description, ...lists, additional].filter(Boolean).join('\n\n');
    if (!body) throw permanentError('Lever posting has no description');
    const c = p.categories || {};
    const extra = [];
    if (c.commitment) extra.push(`Commitment: ${c.commitment}`);
    if (c.team) extra.push(`Team: ${c.team}`);
    if (p.workplaceType) extra.push(`Workplace: ${p.workplaceType}`);
    if (p.country) extra.push(`Country: ${p.country}`);
    if (p.salaryRange && (p.salaryRange.min || p.salaryRange.max)) {
      const s = p.salaryRange;
      extra.push(`Salary: ${s.min || ''}-${s.max || ''} ${s.currency || ''} ${s.interval || ''}`.trim());
    }
    extra.push(...rowExtra(job));
    const locs = Array.isArray(c.allLocations) && c.allLocations.length ? c.allLocations.join('; ') : c.location;
    return composeJd({
      title: p.text || job.title,
      company: job.company,
      location: locs || job.location,
      extra: extra.join('\n'),
      body: capBody(body)
    });
  }

  function ashbyRef(u) {
    if (u.hostname.toLowerCase() !== 'jobs.ashbyhq.com') return null;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 2 || !UUID_RE.test(parts[1])) return null;
    let org = parts[0];
    try { org = decodeURIComponent(org); } catch (_) { /* keep raw */ }
    return { org, id: parts[1].toLowerCase() };
  }

  // One Ashby request returns the whole board, so a batch shares it per org.
  // The fetch itself is not tied to any one row's signal; each caller races
  // its own signal instead.
  const ashbyBoards = new Map(); // org -> { at, promise }

  function ashbyBoard(org) {
    const hit = ashbyBoards.get(org);
    if (hit && Date.now() - hit.at < ASHBY_TTL_MS) return hit.promise;
    const promise = remote(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(org)}?includeCompensation=true`)
      .then((text) => JSON.parse(text));
    const entry = { at: Date.now(), promise };
    ashbyBoards.set(org, entry);
    promise.catch(() => { if (ashbyBoards.get(org) === entry) ashbyBoards.delete(org); });
    return promise;
  }

  function withSignal(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(new Error('Cancelled'));
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error('Cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  async function fromAshby(job, ref, signal) {
    const board = await withSignal(ashbyBoard(ref.org), signal);
    checkAbort(signal);
    const p = (board.jobs || []).find((j) => String(j.id).toLowerCase() === ref.id);
    if (!p) throw permanentError('Ashby posting not found (may be closed)');
    const body = normalizeText(p.descriptionPlain || htmlToText(p.descriptionHtml || ''));
    if (!body) throw permanentError('Ashby posting has no description');
    const extra = [];
    if (p.employmentType) extra.push(`Employment type: ${p.employmentType}`);
    // isRemote is also true on some Hybrid postings, so it only fills in a
    // missing workplace type.
    const workplace = p.workplaceType || (p.isRemote ? 'Remote' : '');
    if (workplace) extra.push(`Workplace: ${workplace}`);
    const country = p.address?.postalAddress?.addressCountry;
    if (country) extra.push(`Country: ${country}`);
    if (p.department) extra.push(`Department: ${p.department}`);
    // Tier summaries carry the period ("12 Week Pro Rated Salary $128K");
    // the top-level summary can drop it.
    const tiers = (p.compensation?.compensationTiers || []).map((t) => normalizeText(t && t.tierSummary)).filter(Boolean);
    const comp = tiers.length ? [...new Set(tiers)].join('; ')
      : (p.compensation?.compensationTierSummary || p.compensation?.scrapeableCompensationSalarySummary);
    if (comp) extra.push(`Compensation: ${comp}`);
    extra.push(...rowExtra(job));
    const locs = [p.location, ...(p.secondaryLocations || []).map((l) => l && l.location)].filter(Boolean);
    return composeJd({
      title: p.title || job.title,
      company: job.company,
      location: locs.length ? locs.join('; ') : job.location,
      extra: extra.join('\n'),
      body: capBody(body)
    });
  }

  function atsSource(applyUrl) {
    let u;
    try { u = new URL(applyUrl); } catch (_) { return null; }
    const gh = greenhouseRef(u);
    if (gh) return (job, signal) => fromGreenhouse(job, gh, signal);
    const lv = leverRef(u);
    if (lv) return (job, signal) => fromLever(job, lv, signal);
    const ab = ashbyRef(u);
    if (ab) return (job, signal) => fromAshby(job, ab, signal);
    return null;
  }

  async function fetchJd(job, { signal } = {}) {
    checkAbort(signal);
    // The caller may hand back a stored copy without our extra fields.
    const simplifyId = job.simplifyId || ((job.key || '').match(/^github:simplify-([0-9a-f-]{36})$/i) || [])[1] || '';
    const applyUrl = job.applyUrl || (job.url && !SIMPLIFY_POST_RE.test(job.url) ? job.url : '');
    const j = { ...job, simplifyId, applyUrl };

    const sources = [];
    if (simplifyId) sources.push((x, s) => fromSimplify(x, s));
    const ats = applyUrl ? atsSource(applyUrl) : null;
    if (ats) sources.push(ats);
    if (!sources.length) throw permanentError('No description source for this row');

    // A transient failure in any source means a later retry may still work,
    // so it wins over a permanent one from another source.
    let lastErr = null;
    let transientErr = null;
    for (const src of sources) {
      checkAbort(signal);
      try {
        return await src(j, signal);
      } catch (e) {
        if (signal && signal.aborted) throw new Error('Cancelled');
        lastErr = e;
        if (!e || !e.permanent) transientErr = transientErr || e;
      }
    }
    throw transientErr || lastErr || permanentError('No description source for this row');
  }

  globalThis.JFSites.register({
    id: 'github',
    label: 'GitHub list',
    matches,
    listJobs,
    fetchJd
  });
})();
