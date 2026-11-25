// Jobright (jobright.ai) list pages: recommended, applied, liked, search.
// Job details come from the Next.js data route for /jobs/info/<id>
// (~20KB JSON with the same pageProps the server renders), falling back to
// the full HTML page's __NEXT_DATA__ when the build id is stale.

(() => {
  if (!globalThis.JFSites) return;
  const { fetchText, composeJd, normalizeText, permanentError } = globalThis.JFSites.util;

  // Canonical link for the user; fetches use location.origin to stay same-origin.
  const ORIGIN = 'https://jobright.ai';
  const ID_RE = /\/jobs\/info\/([0-9a-f]{24})(?:[/?#]|$)/i;
  const BODY_CAP = 12000;
  const NON_LIST = /^\/jobs\/(info|resume|profile)(\/|$)/i;

  let buildId = null;

  function textOf(node) {
    return node ? normalizeText(node.textContent).replace(/\s*\n\s*/g, ' ') : '';
  }

  function jobIdFromLink(a) {
    const m = (a.getAttribute('href') || '').match(ID_RE);
    return m ? m[1].toLowerCase() : null;
  }

  // True when `node` holds a job link for a different job, i.e. it is the
  // list container rather than one card.
  function holdsOtherJob(node, id) {
    for (const a of node.querySelectorAll('a[href*="/jobs/info/"]')) {
      const other = jobIdFromLink(a);
      if (other && other !== id) return true;
    }
    return false;
  }

  function findCard(link, id) {
    // Recommend/search cards carry the job id as the element id.
    const byId = link.closest(`[id="${id}"]`);
    if (byId) return byId;
    const known = link.closest('.job-card-flag-classname, [class*="job-card"], [class*="_job__"]');
    if (known && !holdsOtherJob(known, id)) return known;
    // Generic: climb while the parent still only describes this one job.
    let el = link;
    for (let i = 0; i < 6; i++) {
      const parent = el.parentElement;
      if (!parent || parent === document.body || holdsOtherJob(parent, id)) break;
      el = parent;
    }
    return el;
  }

  function findTitleEl(card, link) {
    for (const h of card.querySelectorAll('h1, h2, h3')) {
      if (textOf(h)) return h;
    }
    const titled = card.querySelector('a[href*="/jobs/info/"][class*="title"], [class*="title"] a[href*="/jobs/info/"]');
    if (titled && textOf(titled)) return titled;
    return link;
  }

  function findCompany(card, titleEl) {
    for (const n of card.querySelectorAll('[class*="company"]')) {
      if (/logo/i.test(String(n.className)) || n.querySelector('img')) continue;
      const t = textOf(n);
      if (t) return t;
    }
    // Recommend cards: the row right after the title starts with the company.
    const next = titleEl.nextElementSibling;
    return next ? textOf(next.firstElementChild || next) : '';
  }

  function findLocation(card) {
    const span = card.querySelector('[class*="metadata"] span');
    return textOf(span);
  }

  function listJobs() {
    const jobs = [];
    const seen = new Set();
    for (const link of document.querySelectorAll('a[href*="/jobs/info/"]')) {
      try {
        const id = jobIdFromLink(link);
        if (!id || seen.has(id) || link.closest('#jf-overlay')) continue;
        const el = findCard(link, id);
        if (!el) continue;
        seen.add(id);
        const titleEl = findTitleEl(el, link);
        // Recommend cards have a tag row above the title with room for a badge;
        // elsewhere the title's own container is used.
        const tagRow = titleEl.tagName !== 'A' ? titleEl.previousElementSibling : null;
        jobs.push({
          key: `jobright:${id}`,
          id,
          title: textOf(titleEl),
          company: findCompany(el, titleEl),
          location: findLocation(el),
          url: `${ORIGIN}/jobs/info/${id}`,
          el,
          markHost: tagRow || titleEl.parentElement || el
        });
      } catch (_) { /* one odd card must not hide the rest */ }
    }
    return jobs;
  }

  function currentBuildId() {
    if (buildId) return buildId;
    const script = document.getElementById('__NEXT_DATA__');
    const m = script && script.textContent.match(/"buildId"\s*:\s*"([^"]+)"/);
    buildId = m ? m[1] : null;
    return buildId;
  }

  function parseNextDataHtml(html) {
    const m = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) throw new Error('Jobright page had no job data');
    const data = JSON.parse(m[1]);
    if (data.buildId) buildId = data.buildId;
    return data.props && data.props.pageProps;
  }

  async function loadPageProps(id, signal) {
    const bid = currentBuildId();
    if (bid) {
      try {
        const text = await fetchText(`${location.origin}/_next/data/${encodeURIComponent(bid)}/jobs/info/${id}.json`, { signal });
        const props = JSON.parse(text).pageProps;
        if (props && props.dataSource) return props;
      } catch (e) {
        if (signal && signal.aborted) throw e;
        buildId = null; // stale build id after a deploy; the HTML route refreshes it
      }
    }
    let html;
    try {
      html = await fetchText(`${location.origin}/jobs/info/${id}`, { signal }, 20000);
    } catch (e) {
      if (/HTTP (404|410)\b/.test(e?.message || '')) throw permanentError('Job removed from Jobright');
      throw e;
    }
    return parseNextDataHtml(html);
  }

  function itemText(x) {
    if (x == null) return '';
    if (typeof x === 'string') return x.trim();
    if (typeof x === 'object') return String(x.skill || x.text || x.name || x.value || '').trim();
    return String(x);
  }

  function list(arr) {
    return Array.isArray(arr) ? arr.map(itemText).filter(Boolean) : [];
  }

  function section(heading, items) {
    return items.length ? `${heading}:\n${items.map((s) => `- ${s}`).join('\n')}` : '';
  }

  // The shared JD condenser (condense.js). Looked up per call; when it is
  // missing the full sections are sent, as before.
  function condenser() {
    const c = globalThis.JFCondense;
    return c && typeof c.signalSentences === 'function' ? c : null;
  }

  // Rescued lines about the right to work go under their own heading; other
  // rescued signals (pay, unpaid, location, years) go under "Other notes".
  const AUTH_RE = /sponsor|visa|\bH-?1B\b|\bOPT\b|\bCPT\b|\bF-1\b|\bJ-1\b|\bTN\b|authori[sz]|citizen|green card|permanent resident|clearance|\bsecret\b|polygraph|public trust|\bITAR\b|\bEAR\b|export|\bU\.?S\.? persons?\b/i;

  function normKey(s) {
    return String(s || '').toLowerCase().replace(/[‘’`]/g, "'").replace(/[–—]/g, '-').replace(/[^a-z0-9+$%'-]+/g, ' ').trim();
  }

  function signalsOf(c, text) {
    if (!c || !text) return [];
    try { return c.signalSentences(text, { maxChars: 4000 }); } catch (_) { return []; }
  }

  // Whole items up to maxChars (at least one); the rest is returned as overflow.
  function capList(items, maxChars) {
    const kept = [];
    const rest = [];
    let used = 0;
    for (const x of items) {
      if (!kept.length || (!rest.length && used + x.length <= maxChars)) { kept.push(x); used += x.length; } else rest.push(x);
    }
    return { kept, rest };
  }

  // Whole sentences up to maxChars (at least one); the rest is overflow.
  function capText(text, maxChars) {
    const t = normalizeText(text);
    if (t.length <= maxChars) return { kept: t, rest: '' };
    const parts = t.split(/(?<=[.!?])\s+/);
    let kept = '';
    let i = 0;
    for (; i < parts.length; i++) {
      const next = kept ? `${kept} ${parts[i]}` : parts[i];
      if (kept && next.length > maxChars) break;
      kept = next;
    }
    return { kept, rest: parts.slice(i).join(' ') };
  }

  // "$4,615/wk - $4,615/wk" → "$4,615/wk".
  function salaryText(s) {
    const t = normalizeText(s);
    const m = t.match(/^(.+?)\s*-\s*(.+)$/);
    return m && m[1] === m[2] ? m[1] : t;
  }

  function buildExtra(jr, required) {
    const must = (jr.detailQualifications && jr.detailQualifications.mustHave) || {};
    const lines = [];
    const add = (label, value) => { if (value) lines.push(`${label}: ${value}`); };
    const title = normalizeText(jr.jobTitle);
    const nlp = normalizeText(jr.jobNlpTitle);
    if (nlp && !normKey(title).includes(normKey(nlp))) add('Normalized title', nlp);
    const locs = list(jr.jobLocations);
    if (locs.length > 1 || (locs[0] && locs[0] !== jr.jobLocation)) add('Locations', locs.join('; '));
    add('Country', jr.countryCode);
    add('Work model', jr.workModel || (jr.isRemote ? 'Remote' : ''));
    add('Employment type', jr.employmentType);
    add('Seniority', jr.jobSeniority);
    add('Start', jr.internHireDate);
    add('Salary', salaryText(jr.salaryDesc));
    // Jobright's yoe list repeats a required line word for word; only new text is kept.
    const reqKey = normKey(required.join('\n'));
    add('Experience required', list(must.yoe).filter((x) => !reqKey.includes(normKey(x))).join(' | '));
    add('Education required', list(must.education).filter((x) => !reqKey.includes(normKey(x))).join(' | '));
    // Tags are mostly company H1B history ("No H1B") or marketing; only the
    // citizenship and clearance tags restate a posting requirement.
    const tags = list(jr.recommendationTags).concat(list(jr.jobTags)).map((t) => t.toLowerCase());
    if (jr.isCitizenOnly === true || tags.includes('u.s. citizen only')) lines.push('US citizenship required: yes');
    if (jr.isClearanceRequired === true || tags.includes('security clearance required')) lines.push('Security clearance required: yes');
    // Jobright's generic work-authorization flag and a missing H1B history are
    // not posting-level sponsorship exclusions, so only positive sponsorship
    // history is passed on; printing "no" would read as a no-sponsorship clause.
    if (jr.isH1bSponsor === true) lines.push('Employer has sponsored H1B before: yes');
    add('Category', list(jr.jobTaxonomyV3).join(' > '));
    // hiddenJob is Jobright's "Hidden Jobs" category, not a closed flag.
    if (jr.isDeleted === true) lines.push('Listing status: closed');
    return lines.join('\n');
  }

  function buildBody(jr, company) {
    const c = condenser();
    const q = jr.qualifications || {};
    const mustHave = list(q.mustHave);
    const required = mustHave.length ? mustHave : list(jr.skillSummaries);
    const preferred = list(q.preferredHave);
    const benefits = list(jr.benefitsSummaries);
    const coreResp = list(jr.coreResponsibilities);
    const companyText = company && (company.companyDesc || company.gptShortDescription) ? String(company.companyDesc || company.gptShortDescription) : '';

    if (!c) {
      // No condenser loaded: the full sections, minus company marketing.
      const parts = [
        jr.jobSummary ? `Summary:\n${jr.jobSummary}` : '',
        section('Responsibilities', coreResp) || (jr.jdResponsibilitySummary ? `Responsibilities:\n${jr.jdResponsibilitySummary}` : ''),
        section('Required qualifications', required),
        section('Preferred qualifications', preferred),
        section('Education', list(jr.educationSummaries)),
        section('Benefits', benefits),
        jr.whyJoinUs ? `Why join:\n${jr.whyJoinUs}` : ''
      ];
      const body = parts.filter(Boolean).join('\n\n');
      return { body: body.length > BODY_CAP ? body.slice(0, BODY_CAP) : body, required };
    }

    const summary = capText(jr.jobSummary || '', 500);
    let respSection = '';
    let respRest = '';
    if (coreResp.length) {
      const r = capList(coreResp, 700);
      respSection = section('Responsibilities', r.kept);
      respRest = r.rest.join('\n');
    } else if (jr.jdResponsibilitySummary) {
      const r = capText(jr.jdResponsibilitySummary, 700);
      respSection = `Responsibilities:\n${r.kept}`;
      respRest = r.rest;
    }
    // Preferred lines are not requirements; only eligibility-related ones are
    // kept, still under their own heading so they do not read as required.
    const prefSignals = preferred.filter((x) => signalsOf(c, x).length);
    const parts = [
      summary.kept ? `Summary:\n${summary.kept}` : '',
      respSection,
      section('Required qualifications', required),
      section('Preferred qualifications (eligibility-related only)', prefSignals),
      section('Education', list(jr.educationSummaries))
    ];
    const sent = normKey(parts.join('\n'));
    const dropped = [summary.rest, respRest, preferred.filter((x) => !prefSignals.includes(x)).join('\n'), benefits.join('\n'), jr.whyJoinUs || '', companyText];
    const seen = new Set();
    const auth = [];
    const other = [];
    for (const s of signalsOf(c, dropped.filter(Boolean).join('\n'))) {
      const k = normKey(s);
      if (!k || seen.has(k) || sent.includes(k)) continue;
      seen.add(k);
      (AUTH_RE.test(s) ? auth : other).push(s);
    }
    parts.push(section('Work authorization notes', auth), section('Other notes', other));
    const body = parts.filter(Boolean).join('\n\n');
    return { body: body.length > BODY_CAP ? body.slice(0, BODY_CAP) : body, required };
  }

  async function fetchJd(job, { signal } = {}) {
    const id = String(job.id || '').toLowerCase();
    if (!/^[0-9a-f]{24}$/.test(id)) throw permanentError('Bad Jobright job id');
    let props;
    try {
      props = await loadPageProps(id, signal);
    } catch (e) {
      if (e && (e.message === 'Cancelled' || e.permanent)) throw e;
      throw new Error(`Jobright detail fetch failed: ${e?.message || e}`);
    }
    const ds = props && props.dataSource;
    const jr = ds && ds.jobResult;
    if (!jr) throw permanentError('Jobright returned no details for this job (removed or not visible)');
    const company = ds.companyResult || null;
    const { body, required } = buildBody(jr, company);
    if (!body) throw permanentError('Jobright job has no description');
    return composeJd({
      title: jr.jobTitle || job.title,
      company: (company && company.companyName) || job.company,
      location: jr.jobLocation || job.location,
      extra: buildExtra(jr, required),
      body
    });
  }

  globalThis.JFSites.register({
    id: 'jobright',
    label: 'Jobright',
    matches(url) {
      return /(^|\.)jobright\.ai$/i.test(url.hostname) &&
        /^\/jobs(\/|$)/i.test(url.pathname) && !NON_LIST.test(url.pathname);
    },
    listJobs,
    fetchJd
  });
})();
