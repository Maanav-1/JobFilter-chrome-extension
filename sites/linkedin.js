// LinkedIn job search / collection lists. Class names on LinkedIn are
// obfuscated and rotate, so cards are found by stable attributes
// (componentkey in the new UI, data-job-id in the classic one) and fields are
// read from document structure. Descriptions come from the public guest
// endpoint, which is same-origin and needs no clicking.

(() => {
  if (!globalThis.JFSites) return;
  const { fetchText, htmlToText, normalizeText, composeJd, permanentError } = globalThis.JFSites.util;

  const NEW_CARD = '[componentkey^="job-card-component-ref-"]';
  const CLASSIC_CARD = '[data-occludable-job-id], [data-job-id]';
  const VIEW_LINK = 'a[href*="/jobs/view/"]';
  const BODY_CAP = 12000;

  const clean = (s) => normalizeText(s).replace(/\s+/g, ' ').trim();
  const stripVerified = (s) => clean(s).replace(/\s*\((verified job)\)\s*$/i, '').replace(/\s+with verification\s*$/i, '');
  const viewUrl = (id) => `https://www.linkedin.com/jobs/view/${id}/`;

  // Visible text of a title node. The new UI renders the title twice (a
  // screen-reader copy with "(Verified job)" and an aria-hidden visual copy).
  function titleText(node) {
    if (!node) return '';
    const visual = node.querySelector(':scope > [aria-hidden="true"]');
    return stripVerified(visual ? visual.textContent : node.textContent);
  }

  // Text-bearing <p> leaves in card order, skipping aria-hidden copies.
  function textParagraphs(card) {
    return [...card.querySelectorAll('p')].filter((p) =>
      !p.querySelector('p') && !p.closest('[aria-hidden="true"]') && clean(p.textContent));
  }

  function readNewCard(card, id) {
    const ps = textParagraphs(card);
    // The title paragraph is the one carrying the aria-hidden visual copy;
    // otherwise it is the first paragraph.
    let ti = ps.findIndex((p) => p.querySelector(':scope > [aria-hidden="true"]'));
    if (ti < 0) ti = 0;
    const titleEl = ps[ti] || null;
    const title = titleText(titleEl);
    const rest = ps.slice(ti + 1).map((p) => clean(p.textContent)).filter((t) => t && t !== title);
    return {
      key: `linkedin:${id}`, id, title,
      company: rest[0] || '',
      location: rest[1] || '',
      url: viewUrl(id),
      el: card,
      markHost: (titleEl && titleEl.parentElement) || card
    };
  }

  function readClassicCard(card, id) {
    const link = card.querySelector(VIEW_LINK);
    let title = '';
    if (link) {
      const visual = link.querySelector('[aria-hidden="true"]');
      title = stripVerified((visual && visual.textContent) || link.getAttribute('aria-label') || '');
      if (!title) title = stripVerified((link.innerText || link.textContent || '').split('\n')[0]);
    }
    const lines = String(card.innerText || card.textContent || '')
      .split('\n').map(clean).filter(Boolean)
      .filter((t) => !title || (t !== title && !t.startsWith(title)));
    return {
      key: `linkedin:${id}`, id, title,
      company: lines[0] || '',
      location: lines[1] || '',
      url: viewUrl(id),
      el: card,
      markHost: (link && link.parentElement) || card
    };
  }

  function listJobs() {
    const jobs = [];
    const seen = new Set();
    const add = (job) => {
      if (!job || seen.has(job.key) || !job.title) return;
      seen.add(job.key);
      jobs.push(job);
    };

    // New UI nests two nodes with the same componentkey; keep the outermost.
    for (const card of document.querySelectorAll(NEW_CARD)) {
      if (card.parentElement && card.parentElement.closest(NEW_CARD)) continue;
      const m = /job-card-component-ref-(\d+)/.exec(card.getAttribute('componentkey') || '');
      if (!m) continue;
      try { add(readNewCard(card, m[1])); } catch (_) { /* one odd card must not break the list */ }
    }

    // Classic UI: <li data-occludable-job-id> wraps <div data-job-id>. Occluded
    // placeholders have no link yet and are skipped until they render.
    for (const card of document.querySelectorAll(CLASSIC_CARD)) {
      if (card.parentElement && card.parentElement.closest(CLASSIC_CARD)) continue;
      const id = card.getAttribute('data-occludable-job-id') || card.getAttribute('data-job-id') || '';
      if (!/^\d{6,}$/.test(id) || !card.querySelector(VIEW_LINK)) continue;
      try { add(readClassicCard(card, id)); } catch (_) { /* keep going */ }
    }

    return jobs;
  }

  function parseDoc(html) {
    try {
      return new DOMParser().parseFromString(String(html), 'text/html');
    } catch (_) {
      return null; // Trusted Types can block parseFromString; see regexJd
    }
  }

  // String-only path for pages where DOM parsing is refused: pull the
  // description block and criteria out of the raw HTML.
  function regexJd(html, job) {
    const s = String(html || '');
    const m = s.match(/class="[^"]*show-more-less-html__markup[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ||
      s.match(/class="[^"]*description__text[^"]*"[^>]*>([\s\S]*?)<\/section>/i);
    if (!m) throw new Error('Could not read the LinkedIn job page');
    let body = htmlToText(m[1]);
    if (!body) throw permanentError('Empty description on LinkedIn for this job');
    if (body.length > BODY_CAP) body = body.slice(0, BODY_CAP);
    const crit = (label) => {
      const r = new RegExp(`${label}\\s*</h3>\\s*<span[^>]*>([\\s\\S]*?)</span>`, 'i').exec(s);
      return r ? clean(htmlToText(r[1])) : '';
    };
    const criteria = {};
    for (const label of CRITERIA) {
      const v = crit(label);
      if (v) criteria[label.toLowerCase()] = v;
    }
    const loc = /class="[^"]*topcard__flavor--bullet[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(s);
    return composeJd({
      title: job.title,
      company: job.company,
      location: job.location || (loc ? clean(htmlToText(loc[1])) : ''),
      extra: criteriaLines(criteria).join('\n'),
      body
    });
  }

  // The guest page's "criteria" list; function and industry help place the
  // role (e.g. Defense and Space) when the description does not.
  const CRITERIA = ['Seniority level', 'Employment type', 'Job function', 'Industries'];

  function criteriaLines(criteria) {
    return CRITERIA.map((label) => {
      const v = criteria[label.toLowerCase()];
      return v ? `${label}: ${v}` : '';
    }).filter(Boolean);
  }

  const textOf = (doc, sel) => clean(doc.querySelector(sel)?.textContent || '');

  async function fetchJd(job, { signal } = {}) {
    let html;
    try {
      html = await fetchText(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${job.id}`, { signal });
    } catch (e) {
      if (/HTTP (429|999)\b/.test(e?.message || '')) {
        throw new Error('LinkedIn is rate-limiting; wait a minute and scan again');
      }
      // The guest endpoint answers 404/410 once a posting is taken down.
      if (/HTTP (404|410)\b/.test(e?.message || '')) throw permanentError('Job no longer available on LinkedIn');
      throw e;
    }

    const doc = parseDoc(html);
    if (!doc) return regexJd(html, job);
    const desc = doc.querySelector('.show-more-less-html__markup') || doc.querySelector('.description__text');
    if (!desc) throw permanentError('No description on LinkedIn for this job');
    desc.querySelectorAll('button, .show-more-less-html__button').forEach((n) => n.remove());
    let body = htmlToText(desc.innerHTML);
    if (!body) throw permanentError('Empty description on LinkedIn for this job');
    if (body.length > BODY_CAP) body = body.slice(0, BODY_CAP);

    const criteria = {};
    doc.querySelectorAll('.description__job-criteria-item').forEach((li) => {
      const k = clean(li.querySelector('h3')?.textContent || '');
      const v = clean(li.querySelector('span')?.textContent || '');
      if (k && v) criteria[k.toLowerCase()] = v;
    });
    const extra = [
      ...criteriaLines(criteria),
      (() => { const pay = textOf(doc, '.compensation__salary, .salary'); return pay ? `Compensation: ${pay}` : ''; })()
    ].filter(Boolean).join('\n');

    return composeJd({
      title: textOf(doc, '.top-card-layout__title, .topcard__title') || job.title,
      company: textOf(doc, '.topcard__org-name-link, .topcard__flavor') || job.company,
      location: job.location || textOf(doc, '.topcard__flavor--bullet'),
      extra,
      body
    });
  }

  globalThis.JFSites.register({
    id: 'linkedin',
    label: 'LinkedIn',
    matches(url) {
      if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return false;
      return /^\/jobs\/(search|search-results|collections)(\/|$)/.test(url.pathname);
    },
    listJobs,
    fetchJd
  });
})();
