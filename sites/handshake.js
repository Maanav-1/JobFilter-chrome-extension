// Handshake job search (app.joinhandshake.com and school subdomains).
// Result cards carry `data-hook="job-result-card | <id>"`; descriptions come
// from the same-origin GraphQL endpoint the app itself uses.

(() => {
  if (!globalThis.JFSites) return;
  const { fetchText, htmlToText, normalizeText, composeJd, permanentError } = globalThis.JFSites.util;

  const MAX_BODY = 12000;
  const GRAPHQL_PATH = '/hs/graphql';

  // Only fields the app's own job-details queries request, so the schema is known.
  const JOB_QUERY = `query JobFilterJobDetails($id: ID!) {
  job(id: $id) {
    id
    title
    description
    employer { id name industry { id name } }
    remote
    onSite
    hybrid
    workLocationType
    locations { id name city state country }
    jobType { id name }
    employmentType { id name }
    workStudy
    duration
    startDate
    endDate
    workSchedule { id hours interval }
    salaryRange { id min max currency paySchedule { id friendlyName } }
    salaryType { id name }
    studentScreen {
      id
      acceptsCptCandidates
      acceptsOptCandidates
      acceptsOptCptCandidates
      workAuthRequired
      workAuthNotDisclosed
      willingToSponsorCandidate
    }
    atsDetail { id educationRequirement }
    jobApplySetting { id additionalInstructions }
  }
}`;

  function isHandshakeHost(host) {
    return host === 'joinhandshake.com' || host.endsWith('.joinhandshake.com');
  }

  // Badges get appended into the title element, so read only its own text
  // nodes to keep the title stable across repeated listJobs() calls.
  function ownText(el) {
    if (!el) return '';
    let s = '';
    for (const n of el.childNodes) if (n.nodeType === 3) s += n.textContent;
    return normalizeText(s);
  }

  function cardId(card, link) {
    const href = link ? link.getAttribute('href') || '' : '';
    const m = href.match(/\/job-search\/(\d+)/) || href.match(/\/jobs\/(\d+)/);
    if (m) return m[1];
    const hook = (card.getAttribute('data-hook') || '').match(/\|\s*(\d+)/);
    return hook ? hook[1] : '';
  }

  // Footer is "Promoted ∙ <location> ∙ 2wk ago"; drop the non-location parts.
  function cardLocation(card) {
    const footer = card.querySelector('[data-hook="job-result-card-footer"]');
    if (!footer) return '';
    const parts = [...footer.querySelectorAll(':scope > span:not([aria-hidden="true"])')]
      .map((s) => normalizeText(s.textContent))
      .filter((t) => t && !/^promoted$/i.test(t) && !/\bago$/i.test(t)
        && !/^(just now|today|yesterday)$/i.test(t) && !/early applicant/i.test(t));
    return parts[0] || '';
  }

  function listJobs() {
    const jobs = [];
    const seen = new Set();
    const cards = document.querySelectorAll('[data-hook^="job-result-card"]');
    for (const card of cards) {
      try {
        if (!/^job-result-card\s*\|/.test(card.getAttribute('data-hook') || '')) continue;
        const link = card.querySelector('a[href*="/job-search/"], a[href*="/jobs/"]');
        const id = cardId(card, link);
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const region = card.querySelector('[role="region"][aria-labelledby]');
        const titleEl = region ? document.getElementById(region.getAttribute('aria-labelledby')) : null;
        const img = card.querySelector('img[alt]');
        const company = normalizeText(img ? img.getAttribute('alt') : '');
        let title = ownText(titleEl);
        if (!title && link) {
          // Overlay link label is "[Selected, ]<company> <title> <meta...>".
          const label = normalizeText(link.getAttribute('aria-label')).replace(/^Selected,\s*/i, '');
          title = company && label.startsWith(company) ? label.slice(company.length).trim() : label;
        }

        jobs.push({
          key: `handshake:${id}`,
          id,
          title,
          company,
          location: cardLocation(card),
          url: `${location.origin}/jobs/${id}`,
          el: card,
          markHost: titleEl || card
        });
      } catch (_) { /* one odd card must not break the list */ }
    }
    return jobs;
  }

  function humanize(s) {
    const t = String(s || '').replace(/_/g, ' ').toLowerCase();
    return t ? t[0].toUpperCase() + t.slice(1) : '';
  }

  // Amounts are in cents (6660000 = $66,600).
  function formatPay(job) {
    const r = job.salaryRange;
    const type = job.salaryType && job.salaryType.name;
    if (!r || (r.min == null && r.max == null)) return type ? `Pay: ${type}` : '';
    const cur = r.currency || 'USD';
    const fmt = (c) => {
      const v = Number(c) / 100;
      const n = v.toLocaleString('en-US', { maximumFractionDigits: v % 1 ? 2 : 0 });
      return cur === 'USD' ? `$${n}` : `${n} ${cur}`;
    };
    const range = r.min != null && r.max != null && r.min !== r.max
      ? `${fmt(r.min)}–${fmt(r.max)}` : fmt(r.min != null ? r.min : r.max);
    const per = r.paySchedule && r.paySchedule.friendlyName ? ` ${r.paySchedule.friendlyName.toLowerCase()}` : '';
    return `Pay: ${range}${per}${type && !/^paid$/i.test(type) ? ` (${type})` : ''}`;
  }

  const MAX_LOCATIONS = 5;
  const US_ALIASES = /(^|,\s*)(usa|us|u\.s\.a?\.?|united states( of america)?)$/i;

  // Names already end in a country ("Palo Alto, CA, USA") or stop at the
  // state; add the country only when it is not there in some spelling.
  function locationName(l) {
    const base = normalizeText(l.name || [l.city, l.state].filter(Boolean).join(', '));
    const country = normalizeText(l.country);
    if (!base) return country;
    if (!country || base.toLowerCase().endsWith(country.toLowerCase())) return base;
    if (/^united states/i.test(country) && US_ALIASES.test(base)) return base;
    return `${base}, ${country}`;
  }

  function formatLocation(job) {
    const locs = [...new Set((job.locations || []).map(locationName).filter(Boolean))];
    const mode = [job.remote && 'Remote', job.hybrid && 'Hybrid', job.onSite && 'Onsite'].filter(Boolean).join(' / ');
    let where = '';
    if (locs.length) {
      where = `based in ${locs.slice(0, MAX_LOCATIONS).join('; ')}`;
      if (locs.length > MAX_LOCATIONS) where += ` and ${locs.length - MAX_LOCATIONS} more`;
    } else if (job.workLocationType === 'USA') where = 'based in United States';
    else if (job.workLocationType === 'WORLDWIDE') where = 'open to any location';
    return [mode, where].filter(Boolean).join(', ');
  }

  // Only the positive flags. workAuthRequired is set on most postings and
  // contradicts the description often enough (both ways) that stating it,
  // or its absence, misleads; the description decides sponsorship.
  function formatWorkAuth(screen) {
    if (!screen) return '';
    const parts = [];
    const opt = screen.acceptsOptCptCandidates || (screen.acceptsOptCandidates && screen.acceptsCptCandidates);
    if (opt) parts.push('Open to candidates with OPT/CPT');
    else if (screen.acceptsOptCandidates) parts.push('Open to candidates with OPT');
    else if (screen.acceptsCptCandidates) parts.push('Open to candidates with CPT');
    if (screen.willingToSponsorCandidate) parts.push('Eligible for visa sponsorship');
    return parts.length ? `Work authorization: ${parts.join('; ')}` : '';
  }

  // Fallback for when condense.js is not loaded in this frame.
  const NOTE_SIGNAL_RE = /\b(sponsor\w*|visa|h-?1b|f-1|j-1|opt|cpt|work authori[sz]ation|authorized to work|employment authori[sz]ation|citizen\w*|green card|permanent resident|u\.?s\.? person|clearance|secret|ts\/sci|polygraph|public trust|itar|export control\w*|unpaid|volunteer|academic credit|stipend|\d+\+?\s*years?|degree|enrolled|enrollment|graduat\w*|relocat\w*)\b/i;

  // Employer notes on the apply step sometimes carry the hard requirement
  // ("must already have a current TS/SCI"); keep only sentences like that.
  function formatApplyNotes(setting) {
    const raw = setting && setting.additionalInstructions;
    if (!raw) return '';
    const text = /<[a-z][\s\S]*>/i.test(raw) ? htmlToText(raw) : normalizeText(raw);
    const C = globalThis.JFCondense;
    let picked = null;
    if (C && typeof C.signalSentences === 'function') {
      try { picked = C.signalSentences(text, { maxChars: 600 }); } catch (_) { picked = null; }
    }
    if (!Array.isArray(picked)) {
      picked = text.split(/(?<=[.!?])\s+|\n+/).map((t) => t.trim())
        .filter((t) => t && NOTE_SIGNAL_RE.test(t));
    }
    const notes = [...new Set(picked.map((t) => normalizeText(t).replace(/\s+/g, ' ')).filter(Boolean))]
      .map((t) => (t.length > 200 ? `${t.slice(0, 197)}...` : t));
    return notes.length ? `Application notes: ${notes.join(' ')}` : '';
  }

  // jobType "Job" just means not an internship or co-op.
  function formatType(job) {
    const kind = job.jobType && job.jobType.name;
    const emp = job.employmentType && job.employmentType.name;
    const kinds = [];
    if (kind && /^job$/i.test(kind)) kinds.push(emp ? `${emp} job` : 'Job (not an internship)');
    else {
      if (kind) kinds.push(kind);
      if (emp) kinds.push(emp);
    }
    if (job.workStudy) kinds.push('Work study');
    const lines = [];
    if (kinds.length) lines.push(`Job type: ${kinds.join(', ')}`);
    const dur = [];
    if (job.duration) dur.push(humanize(job.duration));
    const ws = job.workSchedule;
    if (ws && ws.hours) dur.push(`${ws.hours} hours per ${String(ws.interval || 'week').toLowerCase()}`);
    if (job.startDate || job.endDate) {
      const d = (s) => String(s).slice(0, 10);
      dur.push([job.startDate && `from ${d(job.startDate)}`, job.endDate && `to ${d(job.endDate)}`].filter(Boolean).join(' '));
    }
    if (dur.length) lines.push(`Duration: ${dur.join(', ')}`);
    return lines;
  }

  async function fetchJd(job, { signal } = {}) {
    const meta = document.querySelector('meta[name="csrf-token"]');
    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (meta && meta.content) headers['x-csrf-token'] = meta.content;

    let text;
    try {
      text = await fetchText(GRAPHQL_PATH, {
        method: 'POST',
        headers,
        body: JSON.stringify({ operationName: 'JobFilterJobDetails', variables: { id: String(job.id) }, query: JOB_QUERY }),
        signal
      });
    } catch (e) {
      if (/HTTP 40[13]\b/.test(e?.message || '')) throw new Error('Not signed in to Handshake');
      // The endpoint answers 404 for an unknown or removed job id.
      if (/HTTP (404|410)\b/.test(e?.message || '')) throw permanentError('Job not found on Handshake');
      throw e;
    }

    let data;
    try { data = JSON.parse(text); } catch (_) {
      throw new Error('Unexpected response from Handshake (signed out?)');
    }
    if (Array.isArray(data.errors) && data.errors.length) {
      const msg = data.errors.map((er) => er && er.message).filter(Boolean)[0] || 'GraphQL error';
      throw new Error(`Handshake: ${String(msg).slice(0, 120)}`);
    }
    const j = data.data && data.data.job;
    if (!j) throw permanentError('Job not found on Handshake');

    let body = htmlToText(j.description || '');
    if (!body) throw permanentError('Empty description on Handshake');
    if (body.length > MAX_BODY) body = body.slice(0, MAX_BODY);

    const extra = [
      ...formatType(j),
      formatPay(j),
      formatWorkAuth(j.studentScreen),
      j.atsDetail && j.atsDetail.educationRequirement ? `Education: ${j.atsDetail.educationRequirement}` : '',
      j.employer && j.employer.industry && j.employer.industry.name ? `Employer industry: ${j.employer.industry.name}` : '',
      formatApplyNotes(j.jobApplySetting)
    ].filter(Boolean).join('\n');

    return composeJd({
      title: j.title || job.title,
      company: (j.employer && j.employer.name) || job.company,
      location: formatLocation(j) || job.location,
      extra,
      body
    });
  }

  globalThis.JFSites.register({
    id: 'handshake',
    label: 'Handshake',
    matches(url) {
      if (!isHandshakeHost(url.hostname)) return false;
      // /job-search/<id> is still the list view with one job selected.
      return /^\/job-search(\/\d+)?\/?$/.test(url.pathname) || /^\/stu\/postings\/?$/.test(url.pathname);
    },
    listJobs,
    fetchJd
  });
})();
