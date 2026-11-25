// GEMINI_MODEL_DEFAULT, geminiText, stripFences: gemini.js. DEFAULT_CANDIDATE_PROFILE:
// profile.js. Both are loaded before this file by options.html.
// Wrapped so top-level names here never collide with globals from those files.
(() => {
  const apiKeyInput = document.getElementById('geminiApiKey');
  const modelInput = document.getElementById('geminiModel');
  const sheetIdInput = document.getElementById('sheetId');
  const sheetTableNameInternInput = document.getElementById('sheetTableNameIntern');
  const sheetTableNameFullTimeInput = document.getElementById('sheetTableNameFullTime');
  const saveBtn = document.getElementById('saveConfig');
  const configToast = document.getElementById('configToast');

  const profileInput = document.getElementById('candidateProfile');
  const profileStats = document.getElementById('profileStats');
  const profileLimit = document.getElementById('profileLimit');
  const saveProfileBtn = document.getElementById('saveProfile');
  const resetProfileBtn = document.getElementById('resetProfile');
  const resetConfirm = document.getElementById('resetConfirm');
  const resetConfirmYes = document.getElementById('resetConfirmYes');
  const resetConfirmNo = document.getElementById('resetConfirmNo');
  const profileToast = document.getElementById('profileToast');

  const dropZone = document.getElementById('dropZone');
  const fileInput = document.getElementById('fileInput');
  const uploadStatus = document.getElementById('uploadStatus');
  const uploadStatusText = uploadStatus.querySelector('.upload-status-text');
  const uploadError = document.getElementById('uploadError');

  const verdictCountEl = document.getElementById('verdictCount');
  const clearVerdictsBtn = document.getElementById('clearVerdicts');
  const clearConfirm = document.getElementById('clearConfirm');
  const clearConfirmYes = document.getElementById('clearConfirmYes');
  const clearConfirmNo = document.getElementById('clearConfirmNo');
  const verdictToast = document.getElementById('verdictToast');

  // profile.js is a separate file; if it failed to load, the page still works
  // with an empty default instead of throwing on every reference.
  const DEFAULT_PROFILE = typeof DEFAULT_CANDIDATE_PROFILE === 'string' ? DEFAULT_CANDIDATE_PROFILE : '';

  const WORKER_TIMEOUT_MS = 5000;
  // The worker truncates the profile at this length, so the editor enforces it.
  const PROFILE_MAX_CHARS = 8000;
  const PROFILE_WARN_CHARS = 7200;
  const STATS_REFRESH_MS = 10000;

  function getStorage(keys) {
    return new Promise((resolve) => chrome.storage.local.get(keys, (i) => resolve(i || {})));
  }
  function setStorage(obj) {
    return new Promise((resolve) => chrome.storage.local.set(obj, () => resolve()));
  }

  // Resolves with the worker's response, or rejects if it doesn't answer (worker
  // failed to start, no listener for this type, or it took too long).
  function sendToWorker(msg, timeoutMs = WORKER_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Background worker did not respond.')), timeoutMs);
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          clearTimeout(timer);
          const err = chrome.runtime.lastError;
          // Usually "Receiving end does not exist": the worker isn't running.
          if (err) reject(new Error('Background worker is not responding. Reload the extension and try again.'));
          else if (!res) reject(new Error('Background worker did not respond.'));
          else resolve(res);
        });
      } catch (e) {
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  const toastTimers = new WeakMap();
  function showToast(el, message, isError, durationMs = 2200) {
    clearTimeout(toastTimers.get(el));
    el.textContent = message;
    el.classList.toggle('error', !!isError);
    el.classList.add('show');
    toastTimers.set(el, setTimeout(() => el.classList.remove('show'), durationMs));
  }

  function showUploadError(message) {
    uploadError.textContent = message;
    uploadError.hidden = false;
  }
  function clearUploadError() {
    uploadError.hidden = true;
    uploadError.textContent = '';
  }

  // ---------- API configuration ----------

  async function loadConfig() {
    const { geminiApiKey, geminiModel, sheetId, sheetTableNameIntern, sheetTableNameFullTime, sheetTableName } =
      await getStorage([
        'geminiApiKey', 'geminiModel', 'sheetId',
        'sheetTableNameIntern', 'sheetTableNameFullTime', 'sheetTableName'
      ]);
    if (geminiApiKey) apiKeyInput.value = geminiApiKey;
    if (geminiModel) modelInput.value = geminiModel;
    if (sheetId) sheetIdInput.value = sheetId;
    // Migrate the old single-table setting: it tracked intern roles, so carry it
    // into the intern field when the new key hasn't been set yet.
    if (sheetTableNameIntern) sheetTableNameInternInput.value = sheetTableNameIntern;
    else if (sheetTableName) sheetTableNameInternInput.value = sheetTableName;
    if (sheetTableNameFullTime) sheetTableNameFullTimeInput.value = sheetTableNameFullTime;
  }

  saveBtn.addEventListener('click', async () => {
    const geminiApiKey = apiKeyInput.value.trim();
    const geminiModel = modelInput.value.trim();
    const sheetId = sheetIdInput.value.trim();
    const sheetTableNameIntern = sheetTableNameInternInput.value.trim();
    const sheetTableNameFullTime = sheetTableNameFullTimeInput.value.trim();
    await setStorage({ geminiApiKey, geminiModel, sheetId, sheetTableNameIntern, sheetTableNameFullTime });
    // Drop obsolete keys from previous versions so they can't shadow the new fields.
    chrome.storage.local.remove(['sheetTabName', 'sheetTableName']);
    showToast(configToast, 'Saved ✓', false);
  });

  // ---------- Candidate profile ----------

  // Text as it is in effect right now (stored value, or the default when unset),
  // used to tell whether the textarea has unsaved edits.
  let savedProfileText = DEFAULT_PROFILE;

  function effectiveProfile(stored) {
    return typeof stored === 'string' && stored.trim() ? stored : DEFAULT_PROFILE;
  }

  function isDefaultText(text) {
    return text.trim() === DEFAULT_PROFILE.trim();
  }

  function updateProfileStats() {
    const text = profileInput.value;
    const chars = text.length;
    const tokens = Math.round(chars / 4);
    const parts = [`${chars.toLocaleString()} characters`, `~${tokens.toLocaleString()} tokens`];
    if (isDefaultText(text)) parts.push('default profile');
    if (text.trim() !== savedProfileText.trim()) parts.push('unsaved changes');
    profileStats.textContent = parts.join(' · ');
    profileStats.classList.toggle('dirty', text.trim() !== savedProfileText.trim());
    updateProfileLimit(chars);
  }

  function updateProfileLimit(chars) {
    const max = PROFILE_MAX_CHARS.toLocaleString();
    let msg = '';
    if (chars > PROFILE_MAX_CHARS) {
      msg = `Over the ${max}-character limit — only the first ${max} characters are used. Shorten it before saving.`;
    } else if (chars >= PROFILE_MAX_CHARS) {
      msg = `At the ${max}-character limit — further typing is blocked.`;
    } else if (chars >= PROFILE_WARN_CHARS) {
      msg = `Approaching the ${max}-character limit (${(PROFILE_MAX_CHARS - chars).toLocaleString()} left).`;
    }
    profileLimit.textContent = msg;
    profileLimit.hidden = !msg;
    profileLimit.classList.toggle('over', chars >= PROFILE_MAX_CHARS);
  }

  async function loadProfile() {
    const { candidateProfile } = await getStorage(['candidateProfile']);
    savedProfileText = effectiveProfile(candidateProfile);
    profileInput.value = savedProfileText;
    updateProfileStats();
  }

  // Storing '' for the default means later updates to the built-in default
  // reach users who never customized it.
  async function saveProfileText(text) {
    const trimmed = text.trim().slice(0, PROFILE_MAX_CHARS).trim();
    const stored = !trimmed || isDefaultText(trimmed) ? '' : trimmed;
    await setStorage({ candidateProfile: stored });
    savedProfileText = effectiveProfile(stored);
    profileInput.value = savedProfileText;
    updateProfileStats();
  }

  profileInput.addEventListener('input', updateProfileStats);

  saveProfileBtn.addEventListener('click', async () => {
    try {
      const wasEmpty = !profileInput.value.trim();
      const wasOver = profileInput.value.trim().length > PROFILE_MAX_CHARS;
      await saveProfileText(profileInput.value);
      let msg = 'Profile saved ✓';
      if (wasEmpty) msg = 'Empty profile — default restored ✓';
      else if (wasOver) msg = `Saved ✓ — trimmed to ${PROFILE_MAX_CHARS.toLocaleString()} characters`;
      showToast(profileToast, msg, false, wasOver ? 5000 : 2200);
    } catch (e) {
      showToast(profileToast, `Could not save: ${e.message || e}`, true, 4000);
    }
  });

  function setResetConfirm(open) {
    resetConfirm.hidden = !open;
    resetProfileBtn.hidden = open;
    if (open) resetConfirmNo.focus();
  }
  resetProfileBtn.addEventListener('click', () => setResetConfirm(true));
  resetConfirmNo.addEventListener('click', () => {
    setResetConfirm(false);
    resetProfileBtn.focus();
  });
  resetConfirmYes.addEventListener('click', async () => {
    setResetConfirm(false);
    try {
      await saveProfileText(DEFAULT_PROFILE);
      showToast(profileToast, 'Reset to default ✓', false);
    } catch (e) {
      showToast(profileToast, `Could not reset: ${e.message || e}`, true, 4000);
    }
  });

  // ---------- Draft profile from resume ----------

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result || '';
        const idx = String(result).indexOf('base64,');
        if (idx === -1) {
          reject(new Error('Failed to read file as base64.'));
          return;
        }
        resolve(String(result).slice(idx + 'base64,'.length));
      };
      reader.onerror = () => reject(reader.error || new Error('FileReader error.'));
      reader.readAsDataURL(file);
    });
  }

  const PROFILE_SECTIONS = [
    'TARGET LANES', 'NOT A FIT', 'LEVEL', 'WORK AUTHORIZATION', 'WHAT I HAVE DONE', 'LANGUAGES', 'TOOLS'
  ];

  function draftPrompt(reference) {
    return `Draft a short candidate profile from the attached resume. It is sent with every job-screening request, so it must be compact, factual, and free of filler.

Output plain text in EXACTLY this section format and order, one blank line between sections (LANGUAGES and TOOLS on consecutive lines):

TARGET LANES (fit): <comma-separated role types this candidate fits>. <level, e.g. Internship, co-op, or new-grad level.>

NOT A FIT: <comma-separated role types that do not fit>. <one short clarifying sentence if needed>

LEVEL: <current or most recent degree, school, graduation month and year (earlier degree, year)>. <one short sentence on industry experience, e.g. "No full-time industry experience; two research assistant roles.">

WORK AUTHORIZATION: <status and what it allows>

WHAT I HAVE DONE:
- <Area>: <one line naming the concrete techniques, tools, and scale>
(3 to 6 bullets, grouped by area such as ML research, data science, applied AI, full-stack, not by employer)

LANGUAGES: <programming languages, comma-separated>
TOOLS: <tools, cloud platforms, infrastructure, comma-separated>

Rules:
- TARGET LANES, NOT A FIT, and WORK AUTHORIZATION are the candidate's preferences and visa status, which a resume does not show. Copy those three sections from the reference profile below unless the resume clearly contradicts them.
- LEVEL, WHAT I HAVE DONE, LANGUAGES, and TOOLS come only from the resume. Do not invent anything.
- Do not include the candidate's name, email, phone, address, links, GPA, or the names of employers, labs, advisors, or projects. A school name is allowed only in LEVEL.
- No markdown, no bold, no headings other than the section labels, no code fences, no preamble or closing remarks.

Reference profile (format and preferences only):
${reference}`;
  }

  function cleanDraft(raw) {
    return stripFences(raw)
      .replace(/\*\*/g, '')
      .replace(/^#+\s*/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  async function handleFile(file) {
    clearUploadError();
    if (!file) return;
    if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
      showUploadError('Only PDF files are supported.');
      return;
    }
    const { geminiApiKey, geminiModel } = await getStorage(['geminiApiKey', 'geminiModel']);
    if (!geminiApiKey) {
      showUploadError('Set your Gemini API key above and click Save first.');
      return;
    }
    const model = (geminiModel || '').trim() || GEMINI_MODEL_DEFAULT;
    const reference = profileInput.value.trim() || DEFAULT_PROFILE;

    uploadStatus.hidden = false;
    uploadStatusText.textContent = `Reading ${file.name}…`;
    dropZone.style.pointerEvents = 'none';
    dropZone.setAttribute('aria-busy', 'true');

    try {
      const base64 = await readFileAsBase64(file);
      const raw = await geminiText(geminiApiKey, model, [
        { inline_data: { mime_type: 'application/pdf', data: base64 } },
        { text: draftPrompt(reference) }
      ]);
      const draft = cleanDraft(raw);
      const missing = PROFILE_SECTIONS.filter((s) => !draft.includes(s));
      if (!draft || missing.length > 2) {
        throw new Error('The draft did not follow the profile format. Try again.');
      }
      const truncated = draft.length > PROFILE_MAX_CHARS;
      profileInput.value = truncated ? draft.slice(0, PROFILE_MAX_CHARS).trim() : draft;
      updateProfileStats();
      showToast(
        profileToast,
        truncated
          ? `Draft loaded, cut to ${PROFILE_MAX_CHARS.toLocaleString()} characters — review the end and Save profile`
          : 'Draft loaded — review and Save profile',
        false,
        8000
      );
      profileInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
      profileInput.focus({ preventScroll: true });
    } catch (e) {
      showUploadError(e.message || String(e));
    } finally {
      uploadStatus.hidden = true;
      dropZone.style.pointerEvents = '';
      dropZone.removeAttribute('aria-busy');
      fileInput.value = '';
    }
  }

  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) handleFile(f);
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.add('is-drag');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('is-drag');
    });
  });
  dropZone.addEventListener('drop', (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (f) handleFile(f);
  });

  // ---------- Saved scan verdicts ----------

  async function refreshVerdictStats() {
    try {
      const res = await sendToWorker({ type: 'VERDICT_STATS' });
      if (!res.success) throw new Error(res.error || 'Could not read saved verdicts.');
      const count = Number(res.count) || 0;
      // Older verdicts stay stored but only those for the current profile and
      // rules are used when marking pages.
      const current = Number.isFinite(Number(res.current)) ? Number(res.current) : null;
      let text = `${count.toLocaleString()} saved`;
      if (current !== null) text += ` (${current.toLocaleString()} for your current profile)`;
      verdictCountEl.textContent = text;
      verdictCountEl.classList.remove('error');
      clearVerdictsBtn.disabled = count === 0;
    } catch (e) {
      verdictCountEl.textContent = `Count unavailable: ${e.message || e}`;
      verdictCountEl.classList.add('error');
      clearVerdictsBtn.disabled = false;
    }
  }

  function setClearConfirm(open) {
    clearConfirm.hidden = !open;
    clearVerdictsBtn.hidden = open;
    if (open) clearConfirmNo.focus();
  }
  clearVerdictsBtn.addEventListener('click', () => setClearConfirm(true));
  clearConfirmNo.addEventListener('click', () => {
    setClearConfirm(false);
    clearVerdictsBtn.focus();
  });
  clearConfirmYes.addEventListener('click', async () => {
    setClearConfirm(false);
    clearVerdictsBtn.disabled = true;
    try {
      const res = await sendToWorker({ type: 'CLEAR_VERDICTS' });
      if (!res.success) throw new Error(res.error || 'Could not clear saved verdicts.');
      const n = Number(res.cleared) || 0;
      showToast(verdictToast, `Cleared ${n.toLocaleString()} verdict${n === 1 ? '' : 's'} ✓`, false);
    } catch (e) {
      showToast(verdictToast, e.message || String(e), true, 4000);
    }
    await refreshVerdictStats();
  });

  // ---------- Cross-tab sync ----------

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    // Cleared from another options tab.
    if (changes.jfVerdictsClearedAt) refreshVerdictStats();
    if (!changes.candidateProfile) return;
    // Another options tab saved: follow it unless this tab has unsaved edits.
    const dirty = profileInput.value.trim() !== savedProfileText.trim();
    savedProfileText = effectiveProfile(changes.candidateProfile.newValue);
    if (!dirty) profileInput.value = savedProfileText;
    updateProfileStats();
    refreshVerdictStats();
  });

  // Scans in other tabs add verdicts without any storage event, so poll while
  // this page is visible and refresh whenever it comes back into view.
  let statsTimer = null;
  let statsBusy = false;
  async function refreshStatsIfVisible() {
    if (document.visibilityState !== 'visible' || statsBusy) return;
    statsBusy = true;
    try { await refreshVerdictStats(); } finally { statsBusy = false; }
  }
  function syncStatsTimer() {
    const visible = document.visibilityState === 'visible';
    if (visible && !statsTimer) statsTimer = setInterval(refreshStatsIfVisible, STATS_REFRESH_MS);
    else if (!visible && statsTimer) { clearInterval(statsTimer); statsTimer = null; }
  }
  document.addEventListener('visibilitychange', () => {
    syncStatsTimer();
    refreshStatsIfVisible();
  });
  window.addEventListener('focus', refreshStatsIfVisible);

  loadConfig();
  loadProfile();
  refreshVerdictStats();
  syncStatsTimer();
})();
