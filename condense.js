// Job-description condenser shared by the service worker and the content
// scripts. Pure string code: no DOM, no chrome.* APIs.
//
// The screening questions only need a posting's eligibility facts (work
// authorization, citizenship, clearance, pay, experience, location) plus its
// requirements and duties. condenseJd() keeps those and drops company blurbs,
// benefits and legal boilerplate, but first rescues every eligibility sentence
// from the parts it drops, so a decision signal is never cut.
//
// Wrapped in a function so re-injecting the content scripts (or importScripts
// in the worker) never redeclares top-level names.
(function () {
  'use strict';

  // ---------- regex helpers ----------

  // Make a lowercase regex source match any letter case, so case-sensitive
  // acronyms (ITAR, EAR, OPT, CPT) can live in the same pattern without the
  // i flag ("military" and "opt out" must not match).
  function ci(src) {
    let out = '';
    let inClass = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (ch === '\\') {
        out += ch + (src[i + 1] || '');
        i++;
        continue;
      }
      if (inClass) {
        if (ch === ']') inClass = false;
        out += /[a-z]/.test(ch) ? ch + ch.toUpperCase() : ch;
        continue;
      }
      if (ch === '[') {
        inClass = true;
        out += ch;
        continue;
      }
      out += /[a-z]/.test(ch) ? `[${ch}${ch.toUpperCase()}]` : ch;
    }
    return out;
  }

  const NUM_WORD = '(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten)';
  // "three (3) years".
  const NUM_PAREN = '(?:\\s*\\(\\d+\\))?';

  // Work authorization, citizenship, clearance, export control, unpaid.
  const STRONG_PARTS = [
    ci('\\bsponsor(?:s|ed|ing|ship)?\\b'),
    ci('\\bvisas?\\b'),
    ci('\\bh-?1-?b\\b'),
    '\\b[FJ]-1\\b',
    ci('\\b[fj]1 (?:visa|student|status)'),
    '\\b(?:OPT|CPT|STEM OPT)\\b',
    ci('\\b(?:optional|curricular) practical training\\b'),
    ci('\\b(?:work|employment) authori[sz]ation\\b'),
    ci('\\bauthori[sz]ed to (?:work|be employed)\\b'),
    ci('\\blegally (?:authori[sz]ed|eligible|permitted|able to work)\\b'),
    ci('\\beligible to work\\b'),
    ci('\\bright to work\\b'),
    ci('\\bwork permit\\b'),
    ci('\\bimmigration\\b'),
    ci('\\b(?:now|current(?:ly)?|present(?:ly)?)\\s+(?:or|and|and/or)\\s+(?:at\\s+any\\s+(?:time|point)\\s+)?(?:in\\s+(?:the\\s+)?)?future\\b'),
    ci('\\bcitizen(?:s|ship)?\\b'),
    ci('\\bgreen card'),
    ci('\\b(?:lawful )?permanent residen(?:t|ts|cy|ce)\\b'),
    ci('\\bu\\.?\\s?s\\.?\\s+persons?\\b'),
    ci('\\bclearances?\\b'),
    ci('\\bpolygraph\\b'),
    ci('\\b(?:full[- ]scope|ci|lifestyle)\\s+poly\\b'),
    ci('\\bpublic trust\\b'),
    ci('\\bts/sci\\b'),
    '\\bSCI\\b',
    ci('\\btop secret\\b'),
    '\\b(?:Secret|SECRET)\\b',
    '\\bITAR\\b',
    '\\bEAR\\b',
    ci('\\bexport[- ]control(?:s|led)?\\b'),
    ci('\\bexport (?:regulations?|laws?|licens\\w*|administration)\\b'),
    ci('\\bunpaid\\b'),
    ci('\\bnot (?:be )?paid\\b(?! out)'),
    ci('\\bnon-?paid\\b'),
    ci('\\bno (?:monetary )?compensation\\b(?! (?:information|history|data|discussions?))'),
    ci('\\buncompensated\\b'),
    ci('\\bwithout (?:pay|compensation)\\b'),
    ci('\\b(?:will not|won\'t|do not|does not) (?:receive|earn|get) (?:any )?(?:pay|wages?|compensation|salary)\\b'),
    ci('\\bvolunteer(?:s|ing)?\\b'),
    ci('\\b(?:academic|course|college|school) credit'),
    ci('\\bfor (?:academic )?credit\\b'),
    ci('\\bstipends?\\b'),
    ci('\\bregistered to (?:hire|employ)\\b')
  ];

  // Experience and enrollment.
  const MID_PARTS = [
    ci('\\b\\d+\\s*\\+\\s*(?:years?|yrs?)\\b'),
    ci(`\\b${NUM_WORD}\\s*(?:-|–|—|to)\\s*${NUM_WORD}\\s*\\+?\\s*(?:years?|yrs?)\\b`),
    ci(`\\b(?:a minimum of|minimum of|minimum|at least|min\\.?)\\s+${NUM_WORD}${NUM_PAREN}(?:\\s*(?:-|–|to)\\s*${NUM_WORD}${NUM_PAREN})?\\+?\\s*(?:years?|yrs?)\\b(?!\\s+(?:of age|old))`),
    // "Five or more years", "3 or more years".
    ci(`\\b${NUM_WORD}${NUM_PAREN}\\s+(?:or more|or greater|plus)\\s+(?:years?|yrs?)\\b(?!\\s+(?:of age|old))`),
    ci(`\\b${NUM_WORD}${NUM_PAREN}\\+?\\s*(?:years?|yrs?)['’]?\\s+(?:of\\s+)?(?:[\\w/&-]+,?\\s+){0,4}?experience\\b`),
    ci('\\byears? of (?:[\\w/&+#.-]+\\s+){1,3}?experience\\b'),
    ci('\\benroll(?:ed|ment)\\b'),
    ci('\\bgraduat(?:ion|ing)\\b'),
    ci('\\bpursuing (?:a |an |your )?(?:[\\w\'’-]+\\s+){0,4}?degrees?\\b'),
    ci('\\breturning to school\\b'),
    ci('\\bmatriculated\\b')
  ];

  // Location mode, relocation, pay.
  const WEAK_PARTS = [
    ci('\\b(?:remote(?:ly)?|hybrid|on-?site|in-office|in office|in-person|in person)\\b'),
    ci('\\brelocat(?:e|ion|ing)\\b'),
    ci('\\b(?:must|required to|need to)\\s+(?:reside|live|be located|be based)\\b'),
    '\\$\\s?\\d',
    ci('\\bper hour\\b'),
    ci('\\bhourly\\b'),
    ci('/\\s?(?:hr|hour)\\b'),
    ci('\\bsalar(?:y|ies)\\b'),
    ci('\\bpay (?:range|rate)\\b'),
    '\\b\\d[\\d,.]*\\s?(?:USD|CAD)\\b'
  ];

  const SIGNAL_STRONG_RE = new RegExp(STRONG_PARTS.join('|'));
  const SIGNAL_MID_RE = new RegExp(MID_PARTS.join('|'));
  const SIGNAL_WEAK_RE = new RegExp(WEAK_PARTS.join('|'));
  // Not global, so .test() has no lastIndex state.
  const SIGNAL_RE = new RegExp([...STRONG_PARTS, ...MID_PARTS, ...WEAK_PARTS].join('|'));

  function signalTier(s) {
    if (SIGNAL_STRONG_RE.test(s)) return 0;
    if (SIGNAL_MID_RE.test(s)) return 1;
    if (SIGNAL_WEAK_RE.test(s)) return 2;
    return -1;
  }

  // ---------- boilerplate ----------

  const EEO_HARD_RE = /\b(?:equal (?:employment )?opportunit|without regard (?:to|for)|discriminat|affirmative action|eeo\b|e-?verify|protected (?:veteran|class|characteristic|status)|regardless of (?:race|age|sex|gender|religion|color|colour|national|disability|sexual|marital|veteran|citizenship)|reasonable accommodation|request (?:an )?accommodation|accommodations? (?:is|are) available|need (?:an |any )?accommodation|disabilit(?:y|ies)|(?:may|will) (?:obtain|request|ask for|collect)\b.{0,50}\b(?:nationality|citizenship)|fair chance|arrest (?:or|and) conviction|conviction records?|watchlists?)/i;
  const EEO_LIST_RE = /\b(?:race|religion|creed|colou?r|national origin|ancestry|sex|sexual orientation|gender identity|gender expression|marital status|genetic information|veteran status|military status|pregnancy|age)\b/gi;
  const NOTICE_RE = /\b(?:polygraph protection act|right to work notice|know your rights)\b|\((?:english|spanish)\)/i;
  // Benefit perks that only look like signals ("volunteer days", "wellness stipend").
  const PERK_RE = /\b(?:volunteer (?:time|days?|events?|opportunit\w*|activities|hours|programs?)|to volunteer|giving (?:&|and) volunteer|(?:development|wellness|learning|education(?:al)?|commuter|phone|internet|home[- ]office|gym|fitness|lunch|meal|child\w*|parental|tech(?:nology)?|work[- ]from[- ]home) stipends?|stipends? (?:for|to help) (?:with )?(?:expenses|wellness|learning|your)|relocation (?:assistance|benefits|package)|401\(?k\)?|retirement|pension)\b/i;
  const PERK_PAY_RE = /\b(?:competitive|excellent|generous|attractive)\b[^.]{0,40}\b(?:salary|salaries|compensation|pay)\b|\bcommuter benefits\b|\bsnacks\b/i;
  // Company money, not pay: "raised $50M", "$100 billion portfolio".
  const FUNDING_RE = /\$\s?\d[\d,.]*\s?(?:[MB]\b|million|billion|trillion)|\b(?:raised|funding|valuation|investors|series [a-e])\b/i;
  const PRIVACY_RE = /\b(?:privacy|personal (?:data|information)|data protection|gdpr|ccpa|consumer report\w*|sanctions|criminal (?:history|record|background))\b/i;
  const PAY_WORD_RE = /\b(?:pay|salary|salaries|compensation|wage|wages|range|rate)\b/i;
  const PAY_DISCLAIMER_RE = /\b(?:may vary|vary|varies|estimate[sd]?|good[- ]faith|determined (?:by|based|using)|depend(?:s|ing)? (?:on|upon)|based on|factors|commensurate|in accordance with|required by law|permitted by law|reasonably expected|discretion|pay transparency|legislation|ordinance|subject to change|individual(?:ized)? (?:pay|compensation) decisions?)\b/i;
  const AMOUNT_RE = /\$\s?\d|\b\d[\d,.]*\s?(?:k|K|USD|CAD|EUR|GBP)\b|\d+\s*(?:per|\/)\s*(?:hour|hr|year|yr|month|week)/;
  // A firm eligibility statement survives words like "background investigation".
  const FIRM_RE = /\b(?:must|required|requires?|requirement|only|eligib\w*|ability to obtain|able to obtain|cannot|can not|unable|not able|will not|won't|does not|do not|is not|are not|no)\b/i;
  const FIRM_SIGNAL_RE = /\b(?:sponsor\w*|visas?|citizen\w*|clearances?|U\.?\s?S\.? persons?|ITAR|export|authori[sz]\w*|permanent resident\w*)\b/i;

  // An unpaid / credit-only / volunteer role is a requirement, not a perk,
  // even next to "commuter stipend" or "volunteer opportunities".
  const UNPAID_RE = /\b(?:unpaid|not (?:be )?paid\b(?! out)|non-?paid|no (?:monetary )?compensation|uncompensated|without (?:pay|compensation)|(?:academic|course|college|school) credit|for (?:academic )?credit|volunteer (?:position|role|internship|basis|program)|(?:is|are) (?:a )?volunteers?\b)/i;

  // Clause joins inside one sentence: "…without regard to race; however, due
  // to ITAR, applicants must be U.S. citizens."
  const CLAUSE_SPLIT_RE = /\s*;\s*|,?\s+(?:however|but|although|though|yet|except(?: that)?|whereas|nevertheless|that said)\b,?\s*|^(?:however|but|that said),?\s+|\s+[–—-]\s+|\s+and\s+(?=(?:this|these|the|all|each|any|our|we|applicants?|candidates?|you|they|it|interns?|employees?|successful|selected)\b)/i;
  // A clause that states a requirement ("must be", "requires", "will not sponsor").
  const REQ_VERB_RE = /\b(?:must (?:be|have|hold|obtain|possess|maintain|currently|already|pass|meet)|required|requires?|requirement|only (?:open|available|eligible) to|open only to|(?:is|are) only (?:open|available)|limited to|restricted to|(?:cannot|can ?not|do not|does not|will not|won't|is not able to|are not able to|not able to|unable to)\s+(?:offer\s+|provide\s+|currently\s+)?sponsor\w*|no (?:visa |immigration )?sponsorship|not (?:offer|provide) (?:visa |immigration )?sponsorship)\b/i;
  // "…as required by law", "federal law requires…" describe the employer's duty, not the job's.
  const LAW_RE = /\b(?:required|mandated|permitted|prohibited) (?:by|under) (?:[\w-]+\s+){0,3}?(?:laws?|statutes?|regulations?|ordinances?)\b|\b(?:federal|state|local|applicable) laws? (?:requires?|mandates?)\b|\blaws? requires?\b/i;
  const VERIFY_ANCHOR_RE = /\b(?:e-?verify|form i-9|i-9|homeland security|social security administration)\b/i;
  // Export-control facts are never EEO text ("…because this work is export controlled").
  const EXPORT_FACT_RE = /\bITAR\b|\bEAR\b|\b(?:export[- ]controlled|subject to (?:U\.?S\.? )?export|U\.?\s?S\.? persons?|security clearance)\b/i;

  function isFirmClause(c) {
    if (!SIGNAL_STRONG_RE.test(c) || LAW_RE.test(c) || VERIFY_ANCHOR_RE.test(c) || NOTICE_RE.test(c)) return false;
    if (REQ_VERB_RE.test(c)) return true;
    if (!EXPORT_FACT_RE.test(c)) return false;
    const listHits = c.match(EEO_LIST_RE);
    return !(listHits && listHits.length >= 2);
  }

  const CLAUSE_LEAD_RE = /^(?:however|but|although|though|yet|whereas|nevertheless|that said|except(?: that)?)\b,?\s*/i;

  function splitClauses(s) {
    return s.split(CLAUSE_SPLIT_RE).map((c) => (c || '').trim().replace(CLAUSE_LEAD_RE, '').trim()).filter(Boolean);
  }

  // Clauses of a boilerplate-looking sentence that state a real requirement.
  function firmClauses(s) {
    const clauses = splitClauses(s);
    return clauses.filter(isFirmClause);
  }

  // EEO / non-discrimination / E-Verify / accommodation / privacy /
  // screening-consent / pay-transparency disclaimer text. Its "citizenship"
  // or "national origin" words are not requirements. A clause that states a
  // requirement ("…; however, applicants must be U.S. citizens") is not
  // boilerplate, whatever surrounds it.
  function isBoilerplateContext(sentence) {
    const s = String(sentence || '');
    if (!s.trim() || !boilerplateCore(s)) return false;
    return !firmClauses(s).length;
  }

  function boilerplateCore(s) {
    if (EEO_HARD_RE.test(s)) return true;
    const listHits = s.match(EEO_LIST_RE);
    if (listHits && new Set(listHits.map((w) => w.toLowerCase())).size >= 3) return true;
    if (NOTICE_RE.test(s)) return true;
    if (PERK_RE.test(s) && !AMOUNT_RE.test(s) && !FIRM_SIGNAL_RE.test(s) && !UNPAID_RE.test(s)) return true;
    if (PERK_PAY_RE.test(s) && !AMOUNT_RE.test(s) && !SIGNAL_STRONG_RE.test(s) && !SIGNAL_MID_RE.test(s)) return true;
    if (FUNDING_RE.test(s) && !SIGNAL_STRONG_RE.test(s) && !SIGNAL_MID_RE.test(s) &&
        !/\b(?:per|an?)\s+(?:hour|hr|year|month|week)\b|\/\s?(?:hr|hour|yr|year)\b|\bhourly\b|\bsalary\b|\bpay (?:range|rate)\b/i.test(s)) return true;
    if (PRIVACY_RE.test(s) && !(FIRM_RE.test(s) && FIRM_SIGNAL_RE.test(s))) return true;
    if (PAY_WORD_RE.test(s) && PAY_DISCLAIMER_RE.test(s) && !AMOUNT_RE.test(s) &&
        !SIGNAL_STRONG_RE.test(s) && !SIGNAL_MID_RE.test(s)) return true;
    return false;
  }

  // ---------- normalization ----------

  const NAMED_ENTITIES = {
    nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", mdash: '—', ndash: '–',
    rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', bull: '•', middot: '·',
    trade: '™', reg: '®', copy: '©', ensp: ' ', emsp: ' ', thinsp: ' ', shy: ''
  };

  function decodeEntities(input) {
    let s = input;
    // Twice covers double-encoded text such as "&amp;#xa;".
    for (let i = 0; i < 3; i++) {
      const prev = s;
      s = s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
        if (e[0] === '#') {
          const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
          if (!Number.isFinite(code) || code < 1 || code > 0x10ffff) return m;
          try { return String.fromCodePoint(code); } catch (_) { return m; }
        }
        const v = NAMED_ENTITIES[e.toLowerCase()];
        return v === undefined ? m : v;
      });
      if (s === prev) break;
    }
    return s;
  }

  const KV_RE = /^[A-Z0-9][^:\n]{0,48}:\s+\S/;
  const INLINE_BULLET_RE = /\s*[•●▪]\s*/;

  // "-\nText" → "- Text", "- - x" → "- x", inline "•" / glued " - " lists split
  // onto their own lines, stray entities decoded, whitespace tidied. Idempotent.
  function normalizeBullets(text) {
    let s = decodeEntities(String(text == null ? '' : text));
    s = s.replace(/\r\n?/g, '\n')
      .replace(/[\u00a0\u2007\u202f\t\f\v]/g, ' ')
      .replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, '');
    let lines = s.split('\n').map((l) => l.replace(/ {2,}/g, ' ').trim());
    // Bullet glyphs at line start become "- ".
    lines = lines.map((l) => l
      .replace(/^[•●▪◦‣∙·]\s*/, '- ')
      .replace(/^[*–—]\s+/, '- ')
      .replace(/^-(?=[A-Za-z(])/, '- '));
    // Inline bullet glyphs: "Qualifications• Degree• Years" → separate items.
    const split = [];
    for (const l of lines) {
      if (/[•●▪]/.test(l) && !KV_RE.test(l)) {
        const parts = l.split(INLINE_BULLET_RE).map((p) => p.trim()).filter(Boolean);
        const lead = l.startsWith('- ') ? null : parts.shift();
        if (lead != null) split.push(lead);
        for (const p of parts) split.push(p.startsWith('- ') ? p : `- ${p}`);
        continue;
      }
      split.push(l);
    }
    lines = [];
    for (const l of split) {
      // Glued lists: "…deployment- Build …results- Ship …" (two or more).
      const glued = l.match(/[a-z0-9.,;:)%]- (?=[A-Z])/g);
      if (glued && glued.length >= 2 && !KV_RE.test(l)) {
        l.replace(/([a-z0-9.,;:)%])- (?=[A-Z])/g, '$1\n- ').split('\n').forEach((p) => lines.push(p.trim()));
        continue;
      }
      // Long run-on lists: "A - B - C - D".
      const spaced = l.match(/ - (?=[A-Z])/g);
      if (spaced && spaced.length >= 3 && l.length > 150 && !KV_RE.test(l)) {
        const parts = l.split(/ - (?=[A-Z])/).map((p) => p.trim()).filter(Boolean);
        const lead = l.startsWith('- ') ? parts.shift() : parts.shift();
        lines.push(lead);
        for (const p of parts) lines.push(`- ${p}`);
        continue;
      }
      lines.push(l);
    }
    // "- - x" → "- x"; lone "-" lines join the next text line.
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      let l = lines[i].replace(/^(?:-\s+)+-(?:\s+|$)/, '- ').replace(/^- *$/, '-');
      if (l === '-' || l === '- ') {
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j++;
        if (j < lines.length && !/^-/.test(lines[j])) {
          lines[j] = `- ${lines[j]}`;
          i = j - 1;
        }
        continue;
      }
      out.push(l);
    }
    s = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return joinKeyValues(s);
  }

  // Key/value preambles split over lines ("Clearance Level Must Currently
  // Possess:\n\nNone\n\nPublic Trust/Other Required:\n\nNone") become
  // "Key: value" lines so their values travel with their keys.
  function joinKeyValues(s) {
    const lines = s.split('\n');
    const nextNonBlank = (i) => {
      let j = i;
      while (j < lines.length && !lines[j].trim()) j++;
      return j;
    };
    // Index of the value line when lines[i] is a joinable "Key:" line, else -1.
    const valueAt = (i) => {
      const l = lines[i];
      if (i >= lines.length || !/:$/.test(l) || l.length > 60 || !isHeading(l)) return -1;
      if (classifyHeading(l) === 'drop') return -1;
      const v = nextNonBlank(i + 1);
      const val = lines[v];
      if (v >= lines.length || val.length > 60 || /:$/.test(val) || /^- /.test(val) || /^https?:/i.test(val) || /[.!?]$/.test(val)) return -1;
      return v;
    };
    // Only runs of two or more pairs count, so a lone "Heading:\nline" stays a section.
    const pairs = new Map();
    for (let i = 0; i < lines.length; i++) {
      const v = valueAt(i);
      if (v >= 0) pairs.set(i, v);
    }
    const out = [];
    let prevJoined = false;
    for (let i = 0; i < lines.length; i++) {
      if (pairs.has(i)) {
        const v = pairs.get(i);
        const nextKey = nextNonBlank(v + 1);
        if (prevJoined || pairs.has(nextKey)) {
          out.push(`${lines[i]} ${lines[v]}`);
          i = v;
          prevJoined = true;
          continue;
        }
      }
      if (lines[i].trim()) prevJoined = false;
      out.push(lines[i]);
    }
    return out.join('\n');
  }

  // ---------- headings ----------

  const SMALL_WORDS = new Set(['a', 'an', 'and', 'or', 'of', 'the', 'to', 'for', 'in', 'on', 'at', 'with', 'by', 'from', 'as', 'is', 'are', 'you', 'we', 'our', 'your', 'be', 'do', '&', '+', '/', '-', '–', '—', '@', 'vs']);
  const SENTENCE_CASE_STARTS = new Set(['about', 'what', 'who', 'why', 'how', 'our', 'key', 'basic', 'minimum', 'preferred', 'required', 'responsibilities', 'requirements', 'qualifications', 'benefits', 'perks', 'compensation', 'pay', 'salary', 'location', 'details', 'logistics', 'summary', 'description', 'education', 'skills', 'nice', 'bonus', 'eligibility', 'job', 'role', 'position', 'program', 'internship', 'essential', 'additional', 'desired', 'equal', 'privacy', 'work', 'the', 'full', 'from', 'simplify']);

  function isHeading(line) {
    const t = String(line || '').trim();
    if (!t || t.length > 90 || /^-(\s|$)/.test(t)) return false;
    const colonEnd = /[:：]$/.test(t);
    // "Key: value" lines are content, not headings.
    if (!colonEnd && /:\s+\S/.test(t)) return false;
    const core = t.replace(/\s*[:：]+$/, '').trim();
    if (!core || !/[A-Za-z]/.test(core) || /\$\s?\d/.test(core)) return false;
    const words = core.split(/\s+/);
    if (colonEnd) return words.length <= 12 && !/[.!?]$/.test(core);
    if (words.length > 12 || /[.;]$/.test(core)) return false;
    // Requisition ids and the like make a line content ("Requisition ID 20071102 … Visa Sponsorship No").
    if (/\d{5,}|\d+-\d{3,}/.test(core)) return false;
    const letters = core.replace(/[^A-Za-z]/g, '');
    if (letters.length >= 4 && letters === letters.toUpperCase() && !/\d{3,}/.test(core)) return true;
    const cls = classifyHeading(core);
    if (/[!?,]$/.test(core) && cls === 'unknown') return false;
    if (words.length <= 8 && !/[,!?]/.test(core) || cls !== 'unknown') {
      const sig = words.filter((w) => /^[A-Za-z]/.test(w) && !SMALL_WORDS.has(w.toLowerCase()));
      if (sig.length && sig.every((w) => /^[A-Z]/.test(w))) return true;
    }
    if (cls !== 'unknown' && words.length <= 7 && SENTENCE_CASE_STARTS.has(words[0].toLowerCase().replace(/[^a-z]/g, ''))) return true;
    return false;
  }

  // First match wins.
  const HEADING_RULES = [
    // Pay headings stay even when they also say "Benefits" ("Compensation & Benefits").
    ['keep', /^(?!.*(?:transparen|equal pay|discriminat|\beeo\b|disclaimer|\blaws?\b|notice|statement)).*\b(?:compensation|salary|salaries|wages?|pay)\b/],
    ['drop', /(?:equal (?:employment )?opportunit|\beeo\b|e-?verify|affirmative action|non-?discrimination|diversity|inclusion|accommodation|privacy|pay transparency|recruit\w* (?:scams?|fraud)|\bscams?\b|\bfraud|protecting yourself|disclaimer|benefits? statement|application statements?|identity statement|candidate ai|how we use ai|a note on ai|\bai (?:usage|policy)|talent community|confidentiality|fair chance|for los angeles|#li-|shared closing|descriptionimport|what makes this|^why\b|\bbenefits\b|\bperks\b|what we offer|we offer|what you(?:'ll| will) (?:get|experience)|how you(?:'ll| will) be rewarded|total rewards|life at\b|our commitment|interview|how to apply|^to apply|^apply\b|please apply|apply (?:on|at|through|via|online|here)|application (?:process|and timeline)|what you can expect|a word from|growth opportunit|join (?:us|our)\b|elevate your|launch your|careers?$)/],
    ['elig', /\b(?:work authori[sz]ation|visas?|sponsorship|citizen\w*|clearances?|itar|export|eligibility|u\.?\s?s\.? persons?|immigration|public trust|eligibility & logistics)\b/],
    ['pref', /\b(?:preferred|nice[- ]to[- ]haves?|nice if|bonus|desired|desirable|pluses|sets? you apart|stand out|extras?|valued|good to have)\b/],
    ['req', /\b(?:requirements?|required|qualifications?|qualified|ideal candidates?|must[- ]haves?|basic|minimum|who you are|about you|you have|you bring|bring to|looking for|we need|need to see|we require|you(?:'ll| will) need|skills|experience|education|abilities|what makes you|good fit|great at|core \(essential\)|level \d|success criteria|competenc\w*)\b/],
    ['resp', /(?:responsibilit|what you(?:'ll| will)|you will|you'll|duties|essential functions|day[- ]to[- ]day|\bimpact\b|objectives|\bprojects?\b|in this role|your role|the work\b)/],
    ['summary', /(?:about (?:the|this) (?:role|job|position|opportunity|internship|program|team|co-?op)|^the role|role (?:summary|overview)|position (?:summary|overview|description)|job (?:summary|description|overview)|^description|^summary|simplify summary|opportunity|overview of the role|\binternship\b|program details|\bco-?op\b)/],
    ['keep', /\b(?:compensation|pay|salary|wage|rate|range|stipend|locations?|logistics|details|work (?:model|term|schedule)|schedule|hours|term|dates|tech(?:nology)? stack|technologies|tools|stack)\b/],
    ['drop', /(?:^about\b|^who we are|^our\b|mission|culture|values|what we value|^company|overview$|engineering (?:@|at) )/]
  ];

  function classifyHeading(heading) {
    const h = String(heading || '').toLowerCase().replace(/[’‘`]/g, "'").replace(/\s*[:：]+\s*$/, '').trim();
    if (!h) return 'unknown';
    for (const [cls, re] of HEADING_RULES) if (re.test(h)) return cls;
    return 'unknown';
  }

  // ---------- sentences ----------

  const ABBREV = new Set(['u.s', 'e.g', 'i.e', 'etc', 'inc', 'ltd', 'co', 'corp', 'jr', 'sr', 'st', 'no', 'vs', 'mr', 'mrs', 'ms', 'dr', 'ph.d', 'b.s', 'm.s', 'b.a', 'm.a', 'b.sc', 'm.sc', 'approx', 'dept', 'u.k', 'a.m', 'p.m', 'govt', 'ext', 'fig', 'al', 'u.s.a', 'esp', 'incl', 'min', 'max', 'yrs', 'hrs', 'wk']);

  function splitSentences(text) {
    const s = String(text || '');
    const out = [];
    const re = /[.!?]+["'’”)\]]*\s+(?=["'“‘(\[]?[A-Z0-9$])/g;
    let start = 0;
    let m;
    while ((m = re.exec(s))) {
      if (s[m.index] === '.') {
        const wm = /([A-Za-z][A-Za-z.]*)$/.exec(s.slice(Math.max(start, m.index - 12), m.index));
        if (wm) {
          const w = wm[1].toLowerCase();
          if (ABBREV.has(w) || /^[a-z]$/.test(w) || /^(?:[a-z]\.)+[a-z]$/.test(w)) continue;
        }
      }
      const end = m.index + m[0].length;
      const piece = s.slice(start, end).trim();
      if (piece) out.push(piece);
      start = end;
    }
    const tail = s.slice(start).trim();
    if (tail) out.push(tail);
    return out;
  }

  const keyOf = (s) => String(s).toLowerCase().replace(/[^a-z0-9$+]+/g, '');
  const stripBullet = (l) => l.replace(/^-\s+/, '');

  // ---------- document parsing ----------

  // { header: [lines], sections: [{ heading, cls, lines }] }. Blank lines
  // inside a section are kept (as '') so paragraphs stay apart.
  function parseDoc(norm) {
    const lines = norm.split('\n');
    let i = 0;
    const header = [];
    while (i < lines.length && KV_RE.test(lines[i]) && !isHeading(lines[i])) header.push(lines[i++]);
    // A bare title line at the very top (scraped pages) counts as header.
    if (!header.length && lines.length && lines[0] && lines[0].length <= 120 &&
        !/[.!?:]$/.test(lines[0]) && !/^- /.test(lines[0]) && classifyHeading(lines[0]) !== 'drop' &&
        !(isHeading(lines[0]) && classifyHeading(lines[0]) !== 'unknown')) {
      header.push(lines[i++]);
      while (i < lines.length && KV_RE.test(lines[i]) && !isHeading(lines[i])) header.push(lines[i++]);
    }
    const sections = [];
    let cur = { heading: null, cls: 'unknown', lines: [] };
    for (; i < lines.length; i++) {
      const l = lines[i];
      if (l && isHeading(l) && !(!cur.lines.some(Boolean) && isValueOf(cur.heading, l))) {
        if (cur.heading !== null || cur.lines.some(Boolean)) sections.push(cur);
        cur = { heading: l, cls: classifyHeading(l), lines: [] };
        continue;
      }
      // Our own eligibility block has no blank lines: one ends it, and what
      // follows is the heading-less part of the posting.
      if (!l && cur.heading === ELIGIBILITY_HEADING && cur.lines.some(Boolean)) {
        sections.push(cur);
        cur = { heading: null, cls: 'unknown', lines: [] };
        continue;
      }
      if (!l && (!cur.lines.length || cur.lines[cur.lines.length - 1] === '')) continue;
      cur.lines.push(l);
    }
    if (cur.heading !== null || cur.lines.some(Boolean)) sections.push(cur);
    for (const sec of sections) {
      while (sec.lines.length && sec.lines[sec.lines.length - 1] === '') sec.lines.pop();
      // Blank lines between list items carry nothing.
      sec.lines = sec.lines.filter((l, k, a) => l !== '' || !(/^- /.test(a[k - 1] || '') && /^- /.test(a[k + 1] || '')));
    }
    return { header, sections };
  }

  // Signal items of one line, in order: { text, src }. text is the sentence,
  // or only its requirement clauses when the rest of it is boilerplate.
  function lineSignals(line) {
    const out = [];
    for (const s of splitSentences(stripBullet(line))) {
      if (!SIGNAL_RE.test(s)) continue;
      if (!boilerplateCore(s)) {
        out.push({ text: s, src: s });
        continue;
      }
      const firm = firmClauses(s);
      if (firm.length) out.push({ text: firm.join('; '), src: s });
    }
    return out;
  }

  // Heading words that only name a topic ("Visa Sponsorship", "ITAR/EAR
  // Requirements"); a heading with any other word carries a value ("No Visa
  // Sponsorship", "Clearance Secret", "U.S. Citizens Only").
  const TOPIC_WORDS = new Set(['visa', 'visas', 'sponsorship', 'sponsor', 'work', 'authorization', 'authorisation', 'employment', 'citizenship', 'citizen', 'citizens', 'security', 'clearance', 'clearances', 'export', 'control', 'controls', 'compliance', 'itar', 'ear', 'immigration', 'status', 'requirement', 'requirements', 'information', 'info', 'eligibility', 'u.s', 'us', 'usa', 'person', 'persons', 'public', 'trust', 'details', 'policy', 'note', 'notes', 'level', 'type', 'legal', 'government', 'and', 'or', 'of', 'the', 'for', 'to', '&', '+']);
  function isTopicLabel(h) {
    const words = h.replace(/[:：]+$/, '').toLowerCase().split(/[\s/,()]+/).map((w) => w.replace(/^[^a-z&+]+|[^a-z]+$/g, '')).filter(Boolean);
    return words.length > 0 && words.every((w) => TOPIC_WORDS.has(w));
  }

  // A strong heading that takes a value line ("Work Authorization:", "Visa Sponsorship").
  function takesValue(h) {
    return SIGNAL_STRONG_RE.test(h) && (/[:：]$/.test(h) || isTopicLabel(h));
  }

  // "Visa Sponsorship\nNo", "Security Clearance\nNot Required": a short
  // heading-shaped line right under such a heading is its value, not a new section.
  function isValueOf(heading, line) {
    const t = String(line || '').trim();
    return Boolean(heading) && takesValue(heading) && t.length <= 40 && !/[:：]$/.test(t) &&
      t.split(/\s+/).length <= 4 && (classifyHeading(t) === 'unknown' || VALUE_WORDS_RE.test(t));
  }
  const VALUE_WORDS_RE = /^(?:(?:is |are )?(?:not |no(?:t)? longer )?(?:required|preferred|needed|necessary|available|offered|provided|applicable|accepted|considered)|none|n\/a|yes|no)\b/i;

  const SIGNAL_CLIP = 360;

  // Signal items of a run of lines, in order: { text, keys }. keys are every
  // sentence the item stands for, so callers never repeat them. A heading
  // that is itself a strong signal ("NO VISA SPONSORSHIP") is an item; a pure
  // topic heading ("Work Authorization:") carries the first line of its
  // section ("Work Authorization: Yes"). With `allLines`, lines with no
  // signal are items too (eligibility sections never lose their content).
  function collectSignals(lines, { allLines = false, seen = new Set() } = {}) {
    const out = [];
    const push = (text, srcs) => {
      const k = keyOf(text);
      if (!k || seen.has(k)) return;
      seen.add(k);
      const keys = [k];
      for (const s of srcs) { const sk = keyOf(s); if (sk) { keys.push(sk); seen.add(sk); } }
      out.push({ text, keys });
    };
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (!l) continue;
      if (isHeading(l)) {
        if (SIGNAL_STRONG_RE.test(l) && !isBoilerplateContext(l)) {
          if (takesValue(l)) {
            let j = i + 1;
            while (j < lines.length && !lines[j].trim()) j++;
            const next = j < lines.length && (!isHeading(lines[j]) || isValueOf(l, lines[j])) ? lines[j] : '';
            const first = next ? (splitSentences(stripBullet(next))[0] || '') : '';
            if (first && !(SIGNAL_RE.test(first) && isBoilerplateContext(first))) {
              push(`${l.replace(/\s*[:：]+$/, '')}: ${first}`, [first]);
            } else if (!isTopicLabel(l)) {
              push(l, []);
            }
          } else {
            push(l, []);
          }
          continue;
        }
        // Other topic headings are skipped; a long heading-shaped line
        // carrying a value ("… Visa Sponsorship No") is not.
        if (/:$/.test(l) || l.split(/\s+/).length < 5) continue;
      }
      const sig = lineSignals(l);
      for (const it of sig) push(it.text, [it.src]);
      if (allLines) {
        // The rest of the line, minus boilerplate, as one item after its signals.
        const rest = splitSentences(stripBullet(l)).filter((s) => !SIGNAL_RE.test(s) && !isBoilerplateContext(s));
        if (rest.length) push(rest.join(' '), rest);
      }
    }
    return out;
  }

  // Shorten a run-on "sentence" to the clause around its strongest match.
  // The result, ellipses included, is at most `max` chars.
  function clipSentence(s, max) {
    if (s.length <= max) return s;
    const room = max - 2;
    const tier = signalTier(s);
    const re = [SIGNAL_STRONG_RE, SIGNAL_MID_RE, SIGNAL_WEAK_RE][Math.max(0, tier)];
    const m = re.exec(s);
    const at = m ? m.index : 0;
    let a = Math.max(0, at - Math.floor(room * 0.35));
    let b = Math.min(s.length, a + room);
    a = Math.max(0, b - room);
    if (a > 0) { const sp = s.indexOf(' ', a); if (sp > 0 && sp < at) a = sp + 1; }
    if (b < s.length) { const sp = s.lastIndexOf(' ', b); if (sp > at) b = sp; }
    return `${a > 0 ? '…' : ''}${s.slice(a, b).trim()}${b < s.length ? '…' : ''}`;
  }

  // Every eligibility sentence that is not boilerplate, deduped, in order.
  // Under a cap, work-auth / clearance sentences win over experience, and
  // experience over pay / location; the result stays in document order.
  function signalSentences(text, opts) {
    const maxChars = opts && opts.maxChars !== undefined ? opts.maxChars : 900;
    const all = collectSignals(normalizeBullets(text).split('\n'));
    const cap = Number(maxChars);
    const items = all.map((it, idx) => ({ s: clipSentence(it.text, SIGNAL_CLIP), idx, tier: signalTier(it.text) }));
    if (!Number.isFinite(cap) || cap <= 0) return items.map((it) => it.s);
    let total = items.reduce((n, it) => n + it.s.length + 1, 0);
    if (total <= cap) return items.map((it) => it.s);
    const picked = [];
    total = 0;
    for (const tier of [0, 1, 2]) {
      for (const it of items) {
        if (it.tier !== tier) continue;
        if (total + it.s.length + 1 > cap) continue;
        picked.push(it);
        total += it.s.length + 1;
      }
    }
    return picked.sort((x, y) => x.idx - y.idx).map((it) => it.s);
  }

  // ---------- condensing ----------

  const ELIGIBILITY_HEADING = 'Eligibility & logistics:';
  const SHORT_INPUT_CHARS = 1800;
  const PRIORITY = { req: 0, resp: 1, summary: 2, keep: 3, elig: 3, pref: 4, unknown: 5 };
  // First-round share of the budget left after header + eligibility block.
  const SHARE = { req: 0.42, resp: 0.28, summary: 0.14, keep: 0.12, elig: 0.12, pref: 0.12, unknown: 0.12 };

  function renderDoc(header, blocks) {
    const parts = [];
    if (header.length) parts.push(header.join('\n'));
    for (const b of blocks) {
      const body = [];
      if (b.heading) body.push(b.heading);
      body.push(...b.lines);
      if (body.length) parts.push(body.join('\n'));
    }
    return parts.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function condenseShort(doc) {
    const rescued = [];
    const seen = new Set();
    for (const l of doc.header) for (const s of splitSentences(l)) seen.add(keyOf(s));
    const kept = [];
    for (const sec of doc.sections) {
      if (sec.cls === 'drop') {
        for (const it of collectSignals([sec.heading, ...sec.lines], { seen })) {
          rescued.push(`- ${clipSentence(it.text, SIGNAL_CLIP)}`);
        }
        continue;
      }
      kept.push(sec);
    }
    const blocks = [];
    if (rescued.length) {
      const existing = kept.find((sec) => sec.heading === ELIGIBILITY_HEADING);
      if (existing) existing.lines = [...existing.lines.filter(Boolean), ...rescued];
      else blocks.push({ heading: ELIGIBILITY_HEADING, lines: rescued });
    }
    blocks.push(...kept);
    return renderDoc(doc.header, blocks);
  }

  // Leading sentences of a line that fit in `room` chars.
  function partialLine(line, room) {
    const bullet = /^- /.test(line) ? '- ' : '';
    let acc = '';
    for (const s of splitSentences(stripBullet(line))) {
      const next = acc ? `${acc} ${s}` : s;
      if (bullet.length + next.length > room) break;
      acc = next;
    }
    return acc ? bullet + acc : '';
  }

  function condenseJd(text, opts) {
    const maxChars = opts && opts.maxChars !== undefined ? opts.maxChars : 3500;
    const norm = normalizeBullets(text);
    if (!norm) return '';
    const doc = parseDoc(norm);
    if (norm.length < SHORT_INPUT_CHARS) return condenseShort(doc);
    const budget = Math.max(500, Number(maxChars) || 3500);

    // Header sentences are kept verbatim; never repeat them below.
    const seenSent = new Set();
    for (const l of doc.header) for (const s of splitSentences(l)) seenSent.add(keyOf(s));

    // Eligibility block: every signal sentence outside the header, plus the
    // whole content of eligibility sections. Run-on items are clipped to the
    // clause around their signal.
    const block = [];
    for (const sec of doc.sections) {
      const items = collectSignals([sec.heading, ...sec.lines], { allLines: sec.cls === 'elig', seen: seenSent });
      for (const it of items) block.push(`- ${clipSentence(it.text, SIGNAL_CLIP)}`);
    }
    // A block over the whole budget lists work-auth / clearance items first,
    // so a later safety cap cuts experience / pay / location lines instead.
    const headerLen = doc.header.length ? doc.header.join('\n').length + 2 : 0;
    if (headerLen + ELIGIBILITY_HEADING.length + 1 + block.join('\n').length > budget) {
      const rank = (l) => { const t = signalTier(l); return t < 0 ? 3 : t; };
      block.splice(0, block.length, ...block.map((l, i) => ({ l, i, r: rank(l) }))
        .sort((x, y) => (x.r - y.r) || (x.i - y.i)).map((x) => x.l));
    }

    // Remaining kept content, minus signal / boilerplate / repeated sentences.
    const seenLine = new Set(doc.header.map(keyOf));
    const ordered = doc.sections
      .map((sec, idx) => ({ sec, idx }))
      .filter(({ sec }) => sec.cls !== 'drop' && sec.heading !== ELIGIBILITY_HEADING)
      .sort((a, b) => (PRIORITY[a.sec.cls] - PRIORITY[b.sec.cls]) || (a.idx - b.idx))
      .map(({ sec }) => {
        const lines = [];
        for (const l of sec.lines) {
          if (!l) {
            if (lines.length && lines[lines.length - 1] !== '') lines.push('');
            continue;
          }
          const bullet = /^- /.test(l) ? '- ' : '';
          const keep = splitSentences(stripBullet(l)).filter((s) => {
            const k = keyOf(s);
            return k && !seenSent.has(k) && !isBoilerplateContext(s);
          });
          if (!keep.length) continue;
          const nl = bullet + keep.join(' ');
          const lk = keyOf(nl);
          if (seenLine.has(lk)) continue;
          seenLine.add(lk);
          keep.forEach((s) => seenSent.add(keyOf(s)));
          lines.push(nl);
        }
        while (lines.length && lines[lines.length - 1] === '') lines.pop();
        return { heading: sec.heading, cls: sec.cls, src: lines, taken: [], next: 0, stopped: false };
      })
      .filter((s) => s.src.length);

    const fixed = (doc.header.length ? doc.header.join('\n').length + 2 : 0) +
      (block.length ? ELIGIBILITY_HEADING.length + 1 + block.join('\n').length + 2 : 0);
    let left = budget - fixed;

    const take = (s, limit) => {
      while (s.next < s.src.length && !s.stopped) {
        const l = s.src[s.next];
        const cost = l.length + 1 + (s.taken.length ? 0 : (s.heading ? s.heading.length + 1 : 0) + 2);
        if (cost <= limit && cost <= left) {
          s.taken.push(l);
          s.next++;
          left -= cost;
          limit -= cost;
          continue;
        }
        return cost;
      }
      return 0;
    };
    // Round 1: each class gets a share; round 2 fills what is left in priority order.
    const room0 = Math.max(0, left);
    for (const s of ordered) take(s, Math.floor(room0 * (SHARE[s.cls] || 0.1)));
    for (const s of ordered) {
      if (left <= 0) break;
      take(s, left);
      if (s.next < s.src.length && left > 160) {
        const extra = s.taken.length ? 0 : (s.heading ? s.heading.length + 1 : 0) + 2;
        const part = partialLine(s.src[s.next], left - extra - 1);
        if (part && part.length >= 60) {
          s.taken.push(part);
          left -= part.length + 1 + extra;
        }
        s.stopped = true;
      }
    }

    const blocks = [];
    if (block.length) blocks.push({ heading: ELIGIBILITY_HEADING, lines: block });
    // Heading-less text renders first, so it never reads as part of the
    // section above it when the output is condensed again.
    const rendered = [...ordered.filter((s) => !s.heading), ...ordered.filter((s) => s.heading)];
    for (const s of rendered) {
      while (s.taken.length && s.taken[s.taken.length - 1] === '') s.taken.pop();
      if (s.taken.length) blocks.push({ heading: s.heading, lines: s.taken });
    }
    return renderDoc(doc.header, blocks);
  }

  globalThis.JFCondense = {
    SIGNAL_RE,
    isBoilerplateContext,
    signalSentences,
    condenseJd,
    normalizeBullets
  };
})();
