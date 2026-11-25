// Screening rules: the Decisions API questions sent per job, the "Check this
// JD" prompt generated from them, the title prefilter, and how answers become
// a verdict. Bump RULES_VERSION whenever questions or thresholds change so
// cached verdicts are redone.

const RULES_VERSION = 6;

// Probability thresholds (P = probability the answer is "yes").
const SCREEN_SKIP_P = 0.70;             // any hard/soft rule at or above → skip
const SCREEN_UNSURE_P = 0.40;           // any rule in [0.40, 0.70) → unsure
const SCREEN_LANE_OTHER_SKIP_P = 0.60;  // lane "other" at or above → skip
const SCREEN_LANE_MIN_FIT_P = 0.60;     // combined target-lane probability below this → unsure
const SCREEN_ENTRY_SKIP_BELOW = 0.30;   // entry_level below → skip
const SCREEN_ENTRY_UNSURE_BELOW = 0.55; // entry_level in [0.30, 0.55) → unsure

// Final safety cap: the worker condenses each JD (condense.js) to ~3,500 chars first.
const SCREEN_JD_MAX_CHARS = 4000;
const SCREEN_CONDENSE_CHARS = 2800;
const CHECK_JD_CONDENSE_CHARS = 6000;
const SCREEN_PROFILE_MAX_CHARS = typeof CANDIDATE_PROFILE_MAX_CHARS === 'number' ? CANDIDATE_PROFILE_MAX_CHARS : 8000;

const SCREEN_RULES = {
  citizenship: { label: 'Requires US citizenship or clearance', check: 'may require US citizenship or clearance' },
  no_sponsorship: { label: 'No sponsorship (excludes F-1 / OPT / CPT)', check: 'may exclude F-1 / OPT / CPT' },
  too_senior: { label: 'Requires 3+ years of experience', check: 'may require 3+ years of experience' },
  unpaid: { label: 'Unpaid or credit-only role', check: 'may be unpaid or credit-only' },
  outside_us: { label: 'Located outside the US', check: 'may be located outside the US' },
  low_level: { label: 'Low-level systems work (embedded / OS / hardware)', check: 'may be low-level systems work' },
  wrong_stack: { label: 'Core stack outside yours (.NET / Rails / PHP / native mobile)', check: 'core stack may be outside yours' },
  non_technical: { label: 'Non-engineering role', check: 'may be a non-engineering role' },
  wrong_domain: { label: 'Non-software engineering discipline', check: 'may be a non-software discipline' }
};
const SCREEN_RULE_KEYS = Object.keys(SCREEN_RULES);

const SCREEN_LANE_LABELS = {
  swe: 'Software engineering',
  applied_ai: 'Applied AI / LLM',
  ml: 'ML engineering',
  data_science: 'Data science / analytics',
  data_eng: 'Data engineering',
  devops: 'DevOps / SRE / platform',
  research_eng: 'Research engineering',
  other: 'Other'
};

const SCREEN_OTHER_LABELS = {
  lane_other: 'Outside your target lanes',
  lane_unclear: 'Check: unclear role type',
  lane_maybe_other: 'Check: may be outside your target lanes',
  not_entry: 'Not an entry-level role',
  entry_unclear: 'Check: may not be entry-level'
};

const SCREEN_QUESTIONS = {
  citizenship: {
    type: 'noul',
    instructions: 'Does the job posting require US citizenship, a green card, a security clearance (active or obtainable), Public Trust, or ITAR / export-control "U.S. person" status?',
    criteria: {
      true_description: 'One of these is stated as a requirement for the role.',
      false_description: 'Not required. Generic work-authorization or EEO text does not count.'
    }
  },
  no_sponsorship: {
    type: 'noul',
    instructions: 'Does the job posting state that the employer will not sponsor visas or immigration, or exclude F-1, OPT, or CPT candidates?',
    criteria: {
      true_description: 'Any statement that the employer does not, cannot, or is unable to sponsor visas, H-1B, or any immigration (e.g. "does not sponsor", "unable to offer immigration sponsorship", "no visa sponsorship"); requires authorization now and in the future / without future sponsorship; or excludes F-1, OPT, or CPT. Does not apply if the posting also says F-1 / CPT / OPT candidates may apply or be considered.',
      false_description: 'No sponsorship statement at all; only a generic "must be authorized to work in the US"; sponsorship is available or considered; or the posting says F-1 students on CPT / OPT may apply or be considered, even if it does not sponsor visas.'
    }
  },
  too_senior: {
    type: 'noul',
    instructions: 'Does the job posting require 3+ years of full-time post-graduation work experience (a mid, senior, staff, or principal role)?',
    criteria: {
      true_description: 'A firm 3+ year full-time experience requirement, or clearly mid/senior level.',
      false_description: 'Internship, co-op, new-grad, or entry-level; experience only preferred; or under 3 years.'
    }
  },
  unpaid: {
    type: 'noul',
    instructions: 'Is the role in the job posting unpaid, volunteer, or compensated only with academic credit?',
    criteria: {
      true_description: 'Explicitly unpaid, volunteer, or for academic credit only.',
      false_description: 'Paid, or pay is not mentioned.'
    }
  },
  outside_us: {
    type: 'noul',
    instructions: 'Is the role in the job posting located entirely outside the United States?',
    criteria: {
      true_description: 'Every listed location is outside the US, or remote limited to non-US countries.',
      false_description: 'Any US location, US remote, US hybrid, or location not stated.'
    }
  },
  low_level: {
    type: 'noul',
    instructions: 'Is the day-to-day work in the job posting mainly embedded / firmware, OS / kernel / device drivers, compilers, FPGA / ASIC / chip design, robotics control, or game-engine internals?',
    criteria: {
      true_description: 'One of these is the core of the role.',
      false_description: 'Application, backend, web, data, ML, cloud, or tooling work, even in C/C++.'
    }
  },
  wrong_stack: {
    type: 'noul',
    instructions: 'Is the core required stack in the job posting .NET / C#, Ruby on Rails, PHP / Laravel, Swift / native iOS, Kotlin / native Android, SAP / ABAP, Salesforce / Apex, COBOL / mainframe, or MATLAB / Simulink?',
    criteria: {
      true_description: 'The role centers on one of these stacks.',
      false_description: 'Another or flexible core stack, or these appear only in passing or as nice-to-haves.'
    }
  },
  non_technical: {
    type: 'noul',
    instructions: 'Is the role in the job posting non-engineering: marketing, sales, recruiting, HR, finance / accounting, business analyst, non-engineering product or program management, UX research, customer success, or IT helpdesk?',
    criteria: {
      true_description: 'The main work is one of these, not building software, data, or ML systems.',
      false_description: 'The main work is building software, data, analytics, or ML systems.'
    }
  },
  wrong_domain: {
    type: 'noul',
    instructions: 'Is the main discipline in the job posting a non-software engineering field: mechanical, civil / structural, biomedical hardware, electrical / circuit design, chemistry or wet lab, manufacturing, CAD / BIM, or GIS?',
    criteria: {
      true_description: 'Day-to-day work is in one of these fields, even if some Python or scripting is mentioned.',
      false_description: 'Day-to-day work is software, data, or ML, even in one of these industries.'
    }
  },
  lane: {
    type: 'choice',
    instructions: 'Which lane best describes the main work in the job posting? Pick "other" if none fits or the CANDIDATE PROFILE marks it as not a fit.',
    criteria: {
      swe: 'Software engineering: backend, full-stack, frontend, or general SDE.',
      applied_ai: 'Applied AI: LLM apps, RAG, agents, LLM engineering.',
      ml: 'ML engineering or ML research: modeling, training, MLOps.',
      data_science: 'Data science or data / product analytics.',
      data_eng: 'Data engineering: pipelines, ETL, warehouses, big data.',
      devops: 'DevOps, SRE, platform, infrastructure, or cloud engineering.',
      research_eng: 'Research engineering: building systems for research teams.',
      other: 'None of these (e.g. QA-only, IT support, hardware, non-technical).'
    }
  },
  entry_level: {
    type: 'noul',
    instructions: 'Is the role in the job posting entry-level: an internship, co-op, new-grad / university-grad role, or one requiring 0-2 years of experience?',
    criteria: {
      true_description: 'Internship, co-op, new-grad, or 0-2 years of experience required.',
      false_description: 'Requires more experience, or is clearly mid-level or above.'
    }
  }
};

// The scan questions already state the eligibility rules and only consult the
// profile for lane fit, so a scan sends just the profile's lane sections.
// Sending the rest costs tokens on every job and lets the profile's own
// work-authorization wording compete with the questions'. Profiles without
// these labeled sections are sent whole.
const SCAN_PROFILE_SECTIONS = /^(TARGET LANES|NOT A FIT|LEVEL)\b/i;
function scanProfileText(profileText) {
  const text = String(profileText || '').trim();
  const blocks = text.split(/\n\s*\n/);
  const picked = blocks.filter((b) => SCAN_PROFILE_SECTIONS.test(b.trim()));
  return picked.length >= 2 ? picked.join('\n\n') : text;
}

function buildDecisionInput(profileText, jdText, maxJdChars = SCREEN_JD_MAX_CHARS) {
  const profile = scanProfileText(profileText).slice(0, SCREEN_PROFILE_MAX_CHARS).trim();
  const jd = String(jdText || '').trim().slice(0, maxJdChars);
  return [
    'Every question is about the JOB POSTING. The CANDIDATE PROFILE is context for lane fit only.',
    '',
    'CANDIDATE PROFILE',
    profile,
    '',
    'JOB POSTING',
    jd
  ].join('\n');
}

// Shrinks a JD to what the questions need (condense.js). Falls back to the raw
// text if the condenser is missing or throws; the caller's cap still applies.
function condenseForScreen(text, maxChars = SCREEN_CONDENSE_CHARS) {
  const raw = String(text || '');
  const c = typeof globalThis !== 'undefined' ? globalThis.JFCondense : null;
  if (!c || typeof c.condenseJd !== 'function') return raw;
  try {
    const out = c.condenseJd(raw, { maxChars });
    return out && out.trim() ? out : raw;
  } catch (e) {
    console.warn('[JobFilter] condensing the JD failed, sending it uncut:', e?.message || e);
    return raw;
  }
}

// ---------- "Check this JD" (single page, Flash-Lite) ----------
// The single-page check uses a generative model instead of the Decisions API.
// Its prompt is generated from SCREEN_QUESTIONS / SCREEN_RULES above, so both
// paths screen by the same rules.

const CHECK_JD_HARD_RULES = ['citizenship', 'no_sponsorship', 'too_senior', 'unpaid', 'outside_us'];
const CHECK_JD_SOFT_RULES = ['low_level', 'wrong_stack', 'non_technical', 'wrong_domain'];

const CHECK_JD_SCHEMA = {
  type: 'OBJECT',
  properties: {
    decision: { type: 'STRING', enum: ['Apply', 'Skip', 'Unsure'] },
    reason: { type: 'STRING' }
  },
  required: ['decision', 'reason']
};

function checkJdRuleLines(keys, startAt) {
  return keys.map((key, i) => {
    const q = SCREEN_QUESTIONS[key];
    return [
      `${startAt + i}. ${SCREEN_RULES[key].label.toUpperCase()}: ${q.instructions}`,
      `   Counts: ${q.criteria.true_description}`,
      `   Does not count: ${q.criteria.false_description}`
    ].join('\n');
  }).join('\n');
}

function buildCheckJdSystem(profileText) {
  const profile = String(profileText || '').trim().slice(0, SCREEN_PROFILE_MAX_CHARS).trim();
  const lane = SCREEN_QUESTIONS.lane;
  const entry = SCREEN_QUESTIONS.entry_level;
  // Lanes are sub-bullets of the lane condition (any one fits), not separate
  // conditions. The "other" lane's examples are named as not a fit, so this
  // check and the list scan agree.
  const lanes = Object.entries(lane.criteria)
    .filter(([id]) => id !== 'other')
    .map(([, d]) => `  - ${d}`)
    .join('\n');
  const otherExamples = (/\((?:e\.g\.\s*)?([^)]+)\)/.exec(lane.criteria.other) || [])[1] || '';
  const notFit = otherExamples
    ? `  Not a fit (answer "Skip"): work that fits none of these lanes, e.g. ${otherExamples}.`
    : '  Not a fit (answer "Skip"): work that fits none of these lanes.';
  const hard = checkJdRuleLines(CHECK_JD_HARD_RULES, 1);
  const soft = checkJdRuleLines(CHECK_JD_SOFT_RULES, CHECK_JD_HARD_RULES.length + 1);
  return `You screen one job posting for one candidate, the way an experienced engineering recruiter would: check for blockers first, then judge the technical fit, then give one decision. Every rule is about the JOB POSTING; the CANDIDATE PROFILE is context for lane fit and work authorization only.

CANDIDATE PROFILE
${profile}

WORK AUTHORIZATION
Generic "must be authorized to work in the US", even "without sponsorship" with no future clause, is NOT a blocker: CPT / OPT needs no employer sponsorship. It is a blocker only when the posting explicitly rules out F-1 / OPT / CPT, says it will not sponsor visas, or requires authorization "now and in the future" without sponsorship. EEO, E-Verify, and non-discrimination text that mentions citizenship never counts.

HARD SKIP: answer "Skip" if any of these is clearly stated.
${hard}

SOFT SKIP: answer "Skip" if the role is clearly outside the candidate's lane.
${soft}

APPLY: answer "Apply" only when all of these hold:
- No hard or soft skip applies.
- The main work fits at least one of these target lanes, and the CANDIDATE PROFILE does not mark it as not a fit:
${lanes}
${notFit}
- ${entry.instructions} Counts: ${entry.criteria.true_description}

UNSURE: answer "Unsure" when a blocker is plausible but not clearly stated (for example a clearance that is only "preferred", or sponsorship wording that is ambiguous), when the role type or level is genuinely unclear, or when the posting is too thin to judge. Do not use "Unsure" to avoid a clear call.

REASON
- Name the specific blocker or the specific fit, using the posting's own clause, technology, or domain word (e.g. "Requires active Secret clearance and US citizenship", ".NET / C# core stack", "Backend Python + AWS internship, matches the profile").
- Never use vague phrases such as "not a good match", "doesn't fit", or "severe mismatch".
- At most 20 words.

Respond with only a JSON object: {"decision": "Apply" | "Skip" | "Unsure", "reason": "..."}`;
}

// Title-only prefilter; deliberately conservative so it only skips titles
// that are unambiguous, saving an API call.
const TITLE_ENTRY_RE = /\b(intern(ship)?s?|co-?ops?|new[- ]?grad(uate)?s?|new college grad(uate)?s?|university grad(uate)?s?|graduate|junior|jr\.?(?=\s|$|[,)\-])|entry[- ]level|early[- ]career|apprentice(ship)?s?)(?=$|[^A-Za-z0-9])/i;

// "Lead" / "Staff" only count as seniority when they are not part of a
// business phrase such as "lead generation" or "staff scheduling".
const TITLE_SENIOR_WORD = String.raw`(?:senior|sr\.?|principal|distinguished|lead(?!\s+(?:gen(?:eration)?|scoring|management|routing|qualification|nurtur\w*)\b)|staff(?!\s+(?:scheduling|augmentation|planning|management)\b))`;
const TITLE_ROLE_NOUN = '(?:engineer|engineering|scientist|developer|architect|analyst|researcher|designer|programmer|sde|swe)s?';
// Seniority as the first word ("Senior …", "Director of …").
const TITLE_SENIOR_PREFIX_RE = new RegExp(String.raw`^(${TITLE_SENIOR_WORD}|head of|director|vp|vice president|chief)(?=$|[^A-Za-z0-9])`, 'i');
// Seniority qualifying a role noun ("Lead Data Scientist", "Senior ML Engineer").
const TITLE_SENIOR_PHRASE_RE = new RegExp(String.raw`\b(${TITLE_SENIOR_WORD}\s+(?:[A-Za-z0-9/&+.-]+\s+){0,3}?${TITLE_ROLE_NOUN})\b`, 'i');
// Trailing level qualifier ("Software Engineer, Senior", "… (Staff)").
const TITLE_SENIOR_SUFFIX_RE = new RegExp(String.raw`[,(|\-–—]\s*(${TITLE_SENIOR_WORD})\s*\)?\s*$`, 'i');
const TITLE_MANAGER_RE = /\b(manager|director|head of|vp of|vice president)\b(?=\s*(?:$|[,(|/\-–—]|of\b))/i;

const TITLE_NONTECH_ALWAYS_RE = /\b(sales engineer(ing)?s?|account executives?|accountants?)\b/i;
const TITLE_NONTECH_RE = /\b(marketing|sales|recruit(er|ers|ing)|talent acquisition|human resources|hr|accounting|bookkeep(er|ing))\b/i;
// Any of these means the role may still be technical, so a non-technical
// word elsewhere in the title is not enough to skip it.
const TITLE_TECH_RE = /\b(engineer(s|ing)?|scientists?|science|research|devops|sre|site reliability|cloud|infra(structure)?|llm|technology|systems|software|data|analytics|machine learning|ml|ai|developers?|platform|back[- ]?end|front[- ]?end|full[- ]?stack)\b/i;
// Narrower: a software / data / ML word that outweighs a hardware discipline.
const TITLE_SOFTWARE_RE = /\b(software|data|analytics|machine learning|ml|ai|llm|developers?|back[- ]?end|front[- ]?end|full[- ]?stack|devops|cloud|computer science|web|platform)\b/i;
const TITLE_DOMAIN_ALWAYS_RE = /\b(firmware|fpga|asic|embedded (software|systems?|engineer(s|ing)?|developers?|firmware))\b/i;
const TITLE_DOMAIN_RE = /\b((mechanical|civil|electrical|hardware|structural|chemical|aerospace|manufacturing) engineer(s|ing)?)\b/i;

function titleSkip(reason) {
  return { decision: 'skip', reason, rule: 'title_filter', lane: null, confidence: 0.9, scores: {} };
}

function prefilterTitle(title) {
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  let m = t.match(TITLE_DOMAIN_ALWAYS_RE);
  if (m) return titleSkip(`Non-software title ("${m[0]}")`);
  m = t.match(TITLE_DOMAIN_RE);
  if (m && !TITLE_SOFTWARE_RE.test(t)) return titleSkip(`Non-software title ("${m[0]}")`);
  m = t.match(TITLE_NONTECH_ALWAYS_RE);
  if (m) return titleSkip(`Non-technical title ("${m[0]}")`);
  m = t.match(TITLE_NONTECH_RE);
  if (m && !TITLE_TECH_RE.test(t)) return titleSkip(`Non-technical title ("${m[0]}")`);
  if (!TITLE_ENTRY_RE.test(t)) {
    m = t.match(TITLE_SENIOR_PREFIX_RE) || t.match(TITLE_SENIOR_PHRASE_RE) ||
      t.match(TITLE_SENIOR_SUFFIX_RE) || t.match(TITLE_MANAGER_RE);
    if (m) return titleSkip(`Senior-level title ("${m[1].trim().slice(0, 50)}")`);
  }
  return null;
}

function screenClampP(n) {
  return Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000;
}

function screenNoulP(answer) {
  if (answer == null) return null;
  const raw = typeof answer === 'number' ? answer : answer.noul;
  const n = Number(raw);
  return raw != null && Number.isFinite(n) ? screenClampP(n) : null;
}

// The target lanes overlap (backend vs platform vs data engineering), so the
// model often splits probability across several of them. Fit is therefore
// judged on the combined probability of all non-"other" lanes, and the label
// comes from the strongest of those.
function screenLane(answer) {
  if (!answer || typeof answer !== 'object') return null;
  const probs = (answer.probabilities && typeof answer.probabilities === 'object') ? answer.probabilities : {};
  let id = typeof answer.choice === 'string' ? answer.choice : '';
  if (!SCREEN_LANE_LABELS[id]) id = id ? 'other' : '';

  let bestFit = '';
  let bestFitP = -1;
  let fitSum = 0;
  let otherP = null;
  for (const [k, v] of Object.entries(probs)) {
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    if (k === 'other' || !SCREEN_LANE_LABELS[k]) { otherP = (otherP || 0) + n; continue; }
    fitSum += n;
    if (n > bestFitP) { bestFitP = n; bestFit = k; }
  }

  if (otherP === null && !bestFit) {
    // No distribution returned: fall back to the single choice + confidence.
    if (!id) return null;
    let p = Number(answer.confidence);
    if (!Number.isFinite(p)) p = 0;
    p = screenClampP(p);
    return id === 'other'
      ? { id: 'other', p, fitP: screenClampP(1 - p), fitId: null }
      : { id, p, fitP: p, fitId: id };
  }

  const total = fitSum + (otherP || 0);
  const fitP = total > 0 ? fitSum / total : 0;
  const pOther = total > 0 ? (otherP || 0) / total : 0;
  if (!id) id = pOther >= fitP ? 'other' : bestFit;
  return {
    id,
    p: screenClampP(id === 'other' ? pOther : (Number(probs[id]) || 0) / (total || 1)),
    fitP: screenClampP(fitP),
    fitId: bestFit || null
  };
}

// Answers → { decision, reason, rule, lane, confidence, scores }.
function interpretAnswers(answers) {
  const a = answers || {};
  const scores = {};
  const rules = [];
  for (const key of SCREEN_RULE_KEYS) {
    const p = screenNoulP(a[key]);
    if (p !== null) {
      scores[key] = p;
      rules.push({ key, p });
    }
  }
  const lane = screenLane(a.lane);
  if (lane) scores.lane = lane.p;
  const entry = screenNoulP(a.entry_level);
  if (entry !== null) scores.entry_level = entry;
  if (!rules.length && !lane && entry === null) {
    throw new Error('Gemini Decision returned no usable answers');
  }

  const laneId = lane ? (lane.fitId && lane.fitP > 0.5 ? lane.fitId : lane.id) : null;
  const out = (decision, reason, rule, confidence) => ({
    decision, reason, rule, lane: laneId, confidence: screenClampP(confidence), scores
  });

  // Stable sort keeps rule order as the tie-breaker.
  rules.sort((x, y) => y.p - x.p);
  const top = rules[0] || null;

  if (top && top.p >= SCREEN_SKIP_P) return out('skip', SCREEN_RULES[top.key].label, top.key, top.p);
  const pOther = lane ? 1 - lane.fitP : null;
  if (pOther !== null && pOther >= SCREEN_LANE_OTHER_SKIP_P) {
    return out('skip', SCREEN_OTHER_LABELS.lane_other, 'lane', pOther);
  }
  if (entry !== null && entry < SCREEN_ENTRY_SKIP_BELOW) {
    return out('skip', SCREEN_OTHER_LABELS.not_entry, 'entry_level', 1 - entry);
  }

  if (top && top.p >= SCREEN_UNSURE_P) return out('unsure', `Check: ${SCREEN_RULES[top.key].check}`, top.key, top.p);
  if (!lane) return out('unsure', SCREEN_OTHER_LABELS.lane_unclear, 'lane', 0.5);
  // Combined fit too weak to call: "other" is plausible but not dominant.
  if (lane.fitP < SCREEN_LANE_MIN_FIT_P || !lane.fitId) {
    return out('unsure', SCREEN_OTHER_LABELS.lane_maybe_other, 'lane', lane.fitP);
  }
  if (entry === null || entry < SCREEN_ENTRY_UNSURE_BELOW) {
    return out('unsure', SCREEN_OTHER_LABELS.entry_unclear, 'entry_level', entry === null ? 0.5 : entry);
  }

  const confidence = Math.min(1 - (top ? top.p : 0), lane.fitP, entry);
  return out('apply', `Fits: ${SCREEN_LANE_LABELS[lane.fitId]}, entry-level`, null, confidence);
}
