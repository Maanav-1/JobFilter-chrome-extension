// NUWorks (Symplicity CSM) student job search.
// The result cards carry no job id in the DOM, so ids come from the same
// list endpoint the page itself uses, keyed by the page's query string and
// zipped onto the cards by index (verified by title). The full posting comes
// from the v3 detail endpoint.

(() => {
  if (!globalThis.JFSites) return;
  const { fetchText, htmlToText, normalizeText, composeJd, permanentError } = globalThis.JFSites.util;

  const ID_RE = /^[0-9a-f]{32}$/;
  const PATH_RE = /^\/(students)\/app\/jobs(?:\/search)?\/?$/;
  const MAX_BODY = 12000;
  const RETRY_MS = 10000;
  const MAX_PAGES_CACHED = 30;

  // queryKey -> { models, byTitle } | { pending: true } | { failedAt }.
  // byTitle (normalized title -> Set of ids) is per query so a title from an
  // older result set can never resolve a card on the current one.
  const pages = new Map();
  const info = new Map(); // id -> { title, company, location }

  function norm(s) {
    return normalizeText(s).toLowerCase();
  }

  function portal() {
    const m = location.pathname.match(/^\/([a-z]+)\/app\//);
    return m ? m[1] : 'students';
  }

  function apiHeaders() {
    return { Accept: 'application/json, text/plain, */*', 'X-Requested-System-User': portal() };
  }

  // The SPA mirrors its filters, sort and paging in the URL; currentJobId
  // only selects the open detail pane and does not change the results.
  function queryKey() {
    const qs = new URLSearchParams(location.search);
    qs.delete('currentJobId');
    const pairs = [...qs.entries()].sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1]));
    return new URLSearchParams(pairs).toString();
  }

  // Lets the overlay re-run listJobs once ids arrive: a custom event for
  // listeners, plus a throwaway node so plain MutationObservers fire too.
  function notifyChanged() {
    try { document.dispatchEvent(new CustomEvent('jf:jobs-changed', { detail: { site: 'nuworks' } })); } catch (_) { /* ignore */ }
    try {
      const poke = document.createElement('span');
      poke.hidden = true;
      poke.setAttribute('data-jf-nuworks-sync', '');
      (document.body || document.documentElement).appendChild(poke);
      setTimeout(() => poke.remove(), 0);
    } catch (_) { /* ignore */ }
  }

  async function loadPage(key) {
    pages.set(key, { pending: true });
    try {
      const qs = new URLSearchParams(key);
      qs.set('json_mode', 'read_only');
      qs.set('enable_translation', 'false');
      const text = await fetchText(`/api/v2/jobs?${qs.toString()}`, { headers: apiHeaders() });
      const data = JSON.parse(text);
      const models = (Array.isArray(data?.models) ? data.models : []).filter((m) => ID_RE.test(m?.job_id || ''));
      const byTitle = new Map();
      for (const m of models) {
        const t = norm(m.job_title);
        if (!byTitle.has(t)) byTitle.set(t, new Set());
        byTitle.get(t).add(m.job_id);
        info.set(m.job_id, {
          title: normalizeText(m.job_title),
          company: normalizeText(m.name),
          location: normalizeText(m.job_location)
        });
      }
      if (pages.size > MAX_PAGES_CACHED) pages.delete(pages.keys().next().value);
      pages.set(key, { models, byTitle });
      notifyChanged();
    } catch (_) {
      pages.set(key, { failedAt: Date.now() });
    }
  }

  function ensurePage(key) {
    const entry = pages.get(key);
    if (!entry || (entry.failedAt && Date.now() - entry.failedAt > RETRY_MS)) loadPage(key);
    return entry && entry.models ? entry : null;
  }

  const OURS = '[class^="jf-"], [class*=" jf-"], [data-jf-badge]';

  // Title text without our own badge or other extensions' badges, which get
  // appended into the same box.
  function cardTitle(card) {
    const host = card.querySelector('.list-item-title .list-item-title') || card.querySelector('.list-item-title');
    if (!host) return { host: null, text: '' };
    const span = [...host.children].find((c) => c.tagName === 'SPAN' && !c.matches(OURS) && !/badge/i.test(String(c.className || '')));
    if (span) return { host, text: normalizeText(span.textContent) };
    const clone = host.cloneNode(true);
    clone.querySelectorAll(OURS).forEach((n) => n.remove());
    return { host, text: normalizeText(clone.textContent) };
  }

  function cardIndex(card, fallback) {
    const row = card.querySelector('[id^="list-item-"]');
    const n = row ? parseInt(row.id.slice('list-item-'.length), 10) : NaN;
    return Number.isFinite(n) ? n : fallback;
  }

  // Index first, then a title unique within the current query's results.
  function resolveId(page, index, title) {
    const t = norm(title);
    const m = page.models[index];
    if (m && norm(m.job_title) === t) return m.job_id;
    const ids = page.byTitle.get(t);
    if (ids && ids.size === 1) return ids.values().next().value;
    return '';
  }

  function listJobs() {
    const cards = [...document.querySelectorAll('[role="list"] > [role="listitem"]')]
      .filter((c) => c.querySelector('.list-item-title'));
    if (!cards.length) return [];
    // Cards are listed once their page of results has loaded.
    const page = ensurePage(queryKey());
    if (!page) return [];
    const base = `${location.origin}/${portal()}/app/jobs/detail/`;
    const seen = new Set();
    const jobs = [];
    cards.forEach((card, i) => {
      const { host, text } = cardTitle(card);
      if (!text) return;
      const id = resolveId(page, cardIndex(card, i), text);
      if (!id || seen.has(id)) return;
      seen.add(id);
      const meta = info.get(id) || {};
      let company = meta.company || '';
      let loc = meta.location || '';
      if (!company && !loc) {
        const sub = normalizeText(card.querySelector('.list-item-subtitle')?.textContent || '');
        const cut = sub.lastIndexOf(' - ');
        company = cut >= 0 ? sub.slice(0, cut).trim() : sub;
        loc = cut >= 0 ? sub.slice(cut + 3).trim() : '';
      }
      jobs.push({
        key: `nuworks:${id}`,
        id,
        title: text,
        company,
        location: loc,
        url: base + id,
        el: card,
        markHost: host || card
      });
    });
    return jobs;
  }

  // Symplicity picklists come back as {_id,_label}, arrays of those, or plain strings.
  function labelOf(v) {
    if (v == null) return '';
    if (Array.isArray(v)) return [...new Set(v.map(labelOf).filter(Boolean))].join(', ');
    if (typeof v === 'object') {
      return labelOf(v._label ?? v.skill_name ?? v.title ?? v.address_text ?? v.name ?? '');
    }
    const s = normalizeText(String(v));
    return s === 'null' || s === 'undefined' ? '' : s;
  }

  function compensation(d) {
    const from = labelOf(d.compensation_from);
    const to = labelOf(d.compensation_to);
    if (!from && !to) return '';
    const range = from && to && from !== to ? `${from}-${to}` : (from || to);
    const cur = labelOf(d.compensation_currency_type);
    const code = (cur.match(/\(([A-Z]{3})\)/) || [])[1] || cur;
    return [range, code, labelOf(d.compensation_frequency)].filter(Boolean).join(' ');
  }

  // "Multiple Locations" hides the real list (e.g. Canadian sites), so read
  // location[] then; a bare country is dropped when a city in it is listed.
  function locationOf(d) {
    const direct = labelOf(d.job_location);
    if (direct && !/^multiple locations$/i.test(direct)) return direct;
    // address_text is one line ("Toronto, ON, Canada"); _label splits city
    // and country over two lines.
    const one = (l) => (l && typeof l === 'object' && l.address_text
      ? labelOf(l.address_text) : labelOf(l).replace(/\s*\n\s*/g, ', '));
    const all = [...new Set((Array.isArray(d.location) ? d.location : [d.location]).map(one).filter(Boolean))];
    const covers = (o, l) => o !== l && (o.endsWith(`, ${l}`) || (/^united states$/i.test(l) && /, (usa|us)$/i.test(o)));
    const locs = all.filter((l) => !all.some((o) => covers(o, l)));
    if (!locs.length) return direct;
    const shown = locs.slice(0, 5).join('; ');
    return locs.length > 5 ? `${shown} and ${locs.length - 5} more` : shown;
  }

  // Soft-skill and catch-all tags carry no screening signal.
  const SOFT_SKILL_RE = /^(curiosity|passion|consistency|time management|attention to detail|(written |verbal |oral )?communication( skills)?|interpersonal skills|emotional intelligence|teamwork|team ?work|collaboration|leadership|problem solving|critical thinking|organization(al skills)?|adaptability|creativity|work ethic|self[- ]motivated|engineering|computer science|programming languages?|software (development|engineering))$/i;
  const MAX_SKILLS = 6;

  function skillTags(d) {
    const raw = Array.isArray(d.skills) ? d.skills : (d.skills ? [d.skills] : []);
    const out = [];
    const seen = new Set();
    for (const v of raw) {
      const t = labelOf(v);
      const k = t.toLowerCase().replace(/s$/, '');
      if (!t || SOFT_SKILL_RE.test(t) || seen.has(k)) continue;
      seen.add(k);
      out.push(t);
      if (out.length >= MAX_SKILLS) break;
    }
    return out.join(', ');
  }

  function dateRange(d) {
    const start = labelOf(d.start_date_nu) || labelOf(d.start_date);
    const end = labelOf(d.desired_end_date);
    if (start && end) return `${start} to ${end}`;
    if (start) return `starts ${start}`;
    return end ? `ends ${end}` : '';
  }

  // optcpt is undocumented and defaults to "0" on most postings, so only a
  // positive value is worth stating.
  function optCpt(d) {
    return String(labelOf(d.optcpt)) === '1' ? 'employer marked as accepted' : '';
  }

  // Lines about this student (is_qualified), the posting expiry, GPA floor
  // and department are left out: none of them describe what the job needs.
  function extraLines(d) {
    const pairs = [
      ['Position type', d.job_type],
      ['Desired experience level', d.desired_experience_level],
      ['Work term', d.el_work_term],
      ['Dates', dateRange(d)],
      ['Job length', [d.job_length_ms, d.job_length, d.length, d.duration]],
      ['Hours per week', [d.hours_per_week2, d.hours_per_week]],
      ['Workplace type', d.workplace_type],
      ['Remote/On-site', [d.symp_remote_onsite, d.symp_remote_job]],
      ['Compensation', compensation(d)],
      ['Compensation details', d.compensation_details],
      ['Salary', d.salary],
      ['Payment', [d.payment_type_and_range, d.payment_range, d.payment_frequency, d.compensation_type]],
      ['Employer restricts work authorization to', [d.work_authorization, d.screen_work_authorization]],
      ['Visa sponsorship', [d.csm_visa_sponsorship, d.screen_csm_visa_sponsorship]],
      ['OPT/CPT', optCpt(d)],
      ['Degree level', [d.screen_degree_level, d.degree_level]],
      ['Class level', [d.screen_class_level, d.class_level]],
      ['Applicant type', d.screen_applicant_type],
      ['Job function', [d.job_function2, d.job_function]],
      ['Travel', d.travel_advisory],
      ['Desired skills', skillTags(d)]
    ];
    const lines = [];
    const used = new Set();
    for (const [label, value] of pairs) {
      const text = labelOf(value);
      // Screening fields often repeat the display field verbatim.
      if (!text || used.has(text)) continue;
      used.add(text);
      lines.push(`${label}: ${text}`);
    }
    return lines.join('\n');
  }

  // <li><p>x</p></li> renders as "-\nx", and employers who type "- " inside
  // list items get "- - x"; fold both into one "- x" bullet.
  function tidyBullets(text) {
    let s = String(text || '')
      .replace(/^-[ \t]*\n+(?=\S)/gm, '- ')
      .replace(/^-[ \t]+(?:[-•▪·*][ \t]+)+/gm, '- ');
    const C = globalThis.JFCondense;
    if (C && typeof C.normalizeBullets === 'function') {
      try { s = C.normalizeBullets(s); } catch (_) { /* keep the local fix */ }
    }
    return normalizeText(s);
  }

  async function fetchJd(job, { signal } = {}) {
    const id = String(job?.id || '');
    if (!ID_RE.test(id)) throw permanentError('Missing NUWorks job id');
    let text;
    try {
      text = await fetchText(`/api/v3/jobs/${id}`, { headers: { Accept: 'application/json', 'X-Requested-System-User': portal() }, signal });
    } catch (e) {
      const msg = String(e?.message || e);
      // Signed-out requests get 401; a removed or restricted posting gets 403.
      if (/HTTP 401\b/.test(msg)) throw new Error('Not signed in to NUWorks');
      if (/HTTP (403|404|410)\b/.test(msg)) throw permanentError('Job no longer available on NUWorks');
      throw e;
    }
    let d;
    try { d = JSON.parse(text); } catch (_) {
      // An expired session serves the HTML sign-in page instead of JSON.
      throw new Error('Not signed in to NUWorks (refresh the page)');
    }
    if (!d || typeof d !== 'object' || !d.job_id) throw permanentError('NUWorks returned no job details');

    const parts = [tidyBullets(htmlToText(d.job_desc))];
    const quals = tidyBullets(htmlToText(d.qualifications));
    if (quals) parts.push(`Qualifications:\n${quals}`);
    let body = parts.filter(Boolean).join('\n\n');
    if (body.length > MAX_BODY) body = body.slice(0, MAX_BODY);
    if (!body) throw permanentError('NUWorks posting has no description');

    return composeJd({
      title: labelOf(d.job_title) || job.title,
      company: labelOf(d.employer_name) || labelOf(d.job_emp) || job.company,
      location: locationOf(d) || job.location,
      extra: extraLines(d),
      body
    });
  }

  globalThis.JFSites.register({
    id: 'nuworks',
    label: 'NUWorks',
    matches(url) {
      return /(^|\.)symplicity\.com$/i.test(url.hostname) && PATH_RE.test(url.pathname);
    },
    listJobs,
    fetchJd
  });
})();
