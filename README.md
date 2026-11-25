# JobFilter

A Chrome Extension (Manifest V3) that screens job postings against your candidate profile, scans whole job lists, and logs applications to a Google Sheet — without leaving the page you're on.

A floating, draggable overlay is injected into every tab:

- **Scan next 20** (on job list pages) — takes the next 20 unchecked jobs on the page, fetches each description in the background (no tabs opened), screens it, and marks the row: ✓ apply, ✗ skip, ? unsure, ! couldn't be read. Hover a mark for the reason. Click again for the next 20.
- **Check this JD** — screens the job on the current page with Gemini Flash-Lite and returns Apply / Skip / Unsure with a one-line reason naming the blocker or fit.
- **Log intern / Log full-time** — extracts company / title / notes from the page and appends a row to the matching named Table in your Google Sheet.

No build step. Plain HTML / CSS / vanilla JS. No external runtime dependencies.

---

## Features

- **List scanning** on GitHub job lists (SimplifyJobs and similar README tables), NUWorks (Symplicity), LinkedIn job search, Jobright and Handshake. Descriptions come from each site's own data source using your existing login — Simplify job pages, the NUWorks and Handshake internal APIs, LinkedIn's public job-posting endpoint, Jobright's page data — plus the public Greenhouse / Lever / Ashby APIs for list rows that link straight to an ATS.
- **List screening with Gemini Decision 1** (`gemini-decision-1`): one request per job answers a fixed set of yes/no and choice questions; each answer comes back as a probability, so borderline jobs are marked **?** instead of guessed.
- **Only the parts that matter are sent**: each site adapter picks the structured fields and sections the rules need, and `condense.js` drops boilerplate (about us, benefits, EEO, application text) while always keeping every work-authorization, sponsorship, citizenship, clearance, experience, pay and location sentence. A typical job is ~2–3K characters instead of the full page.
- **Page text never includes application forms** — Check JD scrapes only the posting (Greenhouse, Lever, Ashby, Workday, iCIMS, LinkedIn, NUWorks extractors), never form fields or autofilled values.
- **Candidate profile instead of a resume**: a short text describing your target lanes, what's not a fit, level, work authorization and experience. Editable in Options; can be drafted from a resume PDF.
- **Verdict cache**: every verdict is saved per job, so revisiting a list marks known jobs instantly at no API cost. Verdicts are tied to the profile and rules version — editing the profile re-screens on the next scan.
- **Show only Apply** hides skip rows on the page.
- **Pacing**: all screening calls go through one global limiter that stays under the free-tier limits and waits (with a countdown in the overlay) instead of failing.
- Floating overlay on every page; draggable, position persisted. Visibility is per-tab — clicking the toolbar icon toggles the overlay on the active tab only.
- Site-aware DOM scraping for single job pages (LinkedIn, Workday, Greenhouse, Lever, iCIMS, Symplicity) with a generic fallback; Greenhouse embeds are fetched through the public boards API.
- Sheets append targets a named Sheets-native Table, resolved to its current A1 range, with `insertDataOption=INSERT_ROWS`.
- Robust against extension reloads and SPA re-renders — marks are re-applied when the host page redraws, and an orphaned content script shows a clear "refresh this page" message. Hard timeouts on every action.

---

## File structure

```
chrome-extension/
├── manifest.json      # MV3 manifest, OAuth client ID, host permissions
├── background.js      # service worker: message router, verdict cache, Check JD / Scan / Log, remote fetch allowlist
├── gemini.js          # Gemini generateContent client (Log job, resume → profile draft)
├── decision.js        # Gemini Decisions API client + global rate limiter
├── condense.js        # JD condenser: boilerplate removal, eligibility-sentence rescue (worker + content scripts)
├── screen.js          # screening questions, title prefilter, answers → verdict
├── profile.js         # default candidate profile + profile hash
├── content.js         # overlay UI, scan runner, page marks
├── content.css        # overlay + mark styles, light/dark
├── sites/
│   ├── registry.js    # adapter registry + shared fetch/parse helpers
│   ├── github.js      # GitHub README job tables
│   ├── nuworks.js     # NUWorks / Symplicity job search
│   ├── linkedin.js    # LinkedIn job search
│   ├── jobright.js    # Jobright job lists
│   └── handshake.js   # Handshake job search
├── options.html       # settings page
├── options.js         # config, candidate profile, resume → profile draft, saved verdicts
├── options.css
├── icons/
│   └── icon128.png
└── README.md
```

---

## Setup

### 1. Google Cloud — OAuth client for Sheets

1. <https://console.cloud.google.com/> → create or select a project.
2. **APIs & Services → Library** → enable **Google Sheets API**.
3. **APIs & Services → OAuth consent screen** → User type: **External** → fill app name and support email → add scope `https://www.googleapis.com/auth/spreadsheets` → add yourself as a Test user. (Keep publishing status as **Testing**; Google verification is not needed for personal use.)
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Chrome Extension**
   - Item ID: leave blank for now (filled in step 3)

### 2. Load the unpacked extension

1. `chrome://extensions` → toggle **Developer mode**.
2. **Load unpacked** → select this folder.
3. Copy the **Extension ID** (32 lowercase letters) from the JobFilter card.

### 3. Wire the Extension ID into Google Cloud

1. Back in Google Cloud Credentials → paste the Extension ID into the OAuth client's **Item ID** field → **Create** → copy the **Client ID**.
2. Open `manifest.json` and put the client ID into `oauth2.client_id`.
3. `chrome://extensions` → JobFilter → reload.

### 4. Get a Gemini API key

1. <https://aistudio.google.com/app/apikey> → **Create API key** → copy. The same key is used for list scans (Gemini Decision 1) and for Check JD and logging (Flash-Lite).

### 5. Create the Google Sheet

1. Create a sheet at <https://sheets.google.com>.
2. Add headers in row 1 (suggested): `Company | Title | Date | Status | URL | Notes`.
3. Select the header row + a few data rows → **Format → Convert to table** → name the table (e.g. `Table3`). Make one table for internships and one for full-time roles if you log both.
4. Copy the Sheet ID from the URL (the long string between `/d/` and `/edit`).

### 6. Configure the extension

1. Right-click the JobFilter icon → **Options**.
2. Fill in:
   - **Gemini API key**
   - **Gemini model** — used for Check JD, logging and the resume draft (default: `gemini-3.5-flash-lite`; leave blank to use the default)
   - **Google Sheet ID**
   - **Intern table name** and **Full-time table name** — must match the Sheets-native Table names exactly (case-sensitive)
3. Save.
4. Review the **Candidate profile**. It starts with a default; edit it, or drop a resume PDF into **Draft profile from resume** to generate a draft, review it, then **Save profile**.

---

## Usage

- Click the toolbar icon to toggle the overlay on the active tab. Drag from the 6-dot handle to reposition; the position is saved.

### Scan next 20 (job list pages)
Open a supported list — a GitHub internship list, NUWorks job search, LinkedIn job search, Jobright recommendations, or Handshake job search — and click **Scan next 20**.

1. Jobs already screened are marked immediately from the cache.
2. The next 20 unchecked jobs (page order) are screened, four at a time: obvious title mismatches (e.g. "Senior …", "Mechanical Engineering Co-op") are skipped without an API call; the rest have their description fetched in the background and sent to Gemini Decision 1.
3. Each row gets a mark; hover it for the reason. The overlay shows running totals.
4. Click again for the next 20. When the page is done, scroll (LinkedIn / Jobright load more as you scroll) or go to the next page.

**Stop** cancels the batch. Rows that couldn't be read get **!** and are retried once on a later click. **Show only Apply** hides skip rows.

A batch of 20 usually takes one to two minutes on the free tier; "Waiting for rate limit…" in the overlay is normal pacing, not an error.

### Check this JD
Screens the job on the current page with Gemini Flash-Lite, using the same rules as the list scan, and shows **APPLY**, **SKIP** or **UNSURE** with a one-line reason. On Greenhouse and Lever pages the posting is read from the public API; on other sites only the posting itself is scraped.

### Screening rules
**Skip** when any of these is likely (probability ≥ 0.70):

1. Requires US citizenship, green card, security clearance, Public Trust, or ITAR / export-control status
2. Explicitly no visa sponsorship, "now and in the future without sponsorship", or excludes F-1 / OPT / CPT — generic "authorized to work in the US" is **not** a blocker (CPT / OPT covers it)
3. Requires 3+ years of full-time post-graduation experience
4. Unpaid, volunteer, or academic-credit only
5. Located entirely outside the US
6. Low-level systems work as the core: embedded / firmware, OS / kernel / drivers, compilers, FPGA / chip design, robotics control, game-engine internals (C/C++ application or ML work is fine)
7. Core stack outside your lanes (.NET / C#, Rails, PHP, native iOS / Android, SAP, Salesforce, COBOL, MATLAB)
8. Non-engineering role (marketing, sales, recruiting, HR, finance, BA, non-engineering PM, UX research, customer success, IT helpdesk)
9. Non-software engineering discipline (mechanical, civil, biomedical hardware, electrical / circuit, wet lab, manufacturing, CAD / BIM, GIS)

It also skips roles outside your target lanes or clearly not entry-level. **Unsure** when a rule is borderline (0.40–0.70) or the lane / level is unclear. **Apply** when the role fits a target lane (software, applied AI / LLM, ML, data science, data engineering, DevOps / SRE / platform, research engineering) at internship / co-op / new-grad level and no rule fires.

### Log intern / Log full-time
1. Gemini extracts `{company, title, notes}` from the page.
2. JobFilter authenticates with Google (first time only — token is cached after).
3. The named Table is resolved via `GET /v4/spreadsheets/{id}?fields=sheets(properties(title),tables)`.
4. The row `[company, title, today (MM/DD/YYYY), "Applied", url, notes]` is inserted at the table's lower boundary.
5. Confirmation card shows the target cell, e.g. `'2026'!A12:F12`. Auto-clears after 10s.

---

## Configuration / storage schema

`chrome.storage.local`:

```js
{
  geminiApiKey: "string",
  geminiModel: "string",            // optional; logging + resume draft only
  sheetId: "string",
  sheetTableNameIntern: "string",   // "Log intern" target table
  sheetTableNameFullTime: "string", // "Log full-time" target table
  candidateProfile: "string",       // '' = use the built-in default
  jfShowOnlyApply: boolean,
  jfVerdictsClearedAt: number,      // set when saved verdicts are cleared
  jfDecisionDaily: { ... },         // daily request counter (per API key, US-Pacific date)
  overlayPosition: { x, y } | null
}
```

`chrome.storage.session`: `jfDecisionWindow` — the limiter's rolling one-minute window, kept across worker restarts.

IndexedDB (service worker): database `jobfilter`, store `verdicts` — one saved verdict per job key (newest 4,000 kept).

---

## Architecture notes

- **No build step.** Plain MV3 — the folder loads directly via `chrome://extensions → Load unpacked`.
- **Service worker** (`background.js`) makes every cross-origin call: Gemini, Sheets, and an allowlisted remote fetch for job data (Simplify, Greenhouse, Lever, Ashby — exact hosts, redirects re-checked). The Decisions API key is sent in the `x-goog-api-key` header; Sheets uses an OAuth token from `chrome.identity.getAuthToken`.
- **Rate limiting** (`decision.js`): one limiter for all tabs keeps a rolling minute under 47,500 tokens and 180 requests, at most 4 requests in flight, and a daily cap under 10,000 requests. Token use is estimated before each call and corrected from the response's usage. 429s back off 8 s / 20 s / 45 s; timeouts, network errors and 5xx retry after 1 s / 3 s; a bad key, missing model, or exhausted daily quota stops the scan with a clear message.
- **Site adapters** (`sites/*.js`) each implement `matches(url)`, `listJobs()` (synchronous, DOM order) and `fetchJd(job, {signal})`. They register into a shared registry that `content.js` reads; adding a site means adding one file and listing it in `manifest.json` and `CONTENT_SCRIPT_FILES` in `background.js`.
- **Content script** (`content.js`) is a single IIFE with a `window.__jfOverlayInjected` guard. Page marks live in memory keyed by job, and a throttled MutationObserver re-applies them when the host page re-renders. The observer and URL polling only run on the supported job sites.
- **Overlay visibility is per-tab.** A toolbar click injects the content scripts if needed and sends one `{ type: 'TOGGLE' }` to the active tab.

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Access blocked: JobFilter has not completed verification` | OAuth consent screen is in Testing mode and your account isn't a test user | Google Cloud → OAuth consent screen → add your email under Test users |
| Scan section doesn't appear | Not on a supported list page, or the list hasn't loaded yet | Open the job search / list view (not a single job page) and wait for results |
| Many **!** marks on NUWorks / Handshake | Signed out of the site | Sign in again on that tab, then scan |
| "Daily Gemini Decision limit reached" | Free tier allows 10,000 requests/day per project | Wait for midnight Pacific, or enable billing on the Cloud project |
| "Waiting for rate limit…" during a scan | Normal pacing under the per-minute token limit | Nothing to do |
| `models/<name> is not found for API version v1beta` | Wrong Gemini model ID for logging | Leave the model blank in Options to use the default |
| `Unable to parse range: Table3` | Table name doesn't match | Confirm the Table name matches exactly (case-sensitive) |
| Spinner hangs / "refresh this page" | Content script orphaned by an extension reload | Refresh the tab |
| `Google sign-in failed` | OAuth token expired / revoked | `chrome://extensions` → reload the extension, then log again to re-consent |

To clear a stuck token, run this in the extension service worker console (`chrome://extensions` → JobFilter → "service worker"):
```js
chrome.identity.clearAllCachedAuthTokens(() => console.log('cleared'))
```

---

## API quotas

- **Gemini Decision 1 (free tier, per project)**: 200 requests/min, 50,000 tokens/min, 10,000 requests/day. One request per screened job (~2K input tokens after condensing; only input is billed). The limiter stays under these automatically.
- **Gemini Flash-Lite**: used for Check this JD, Log intern / Log full-time, and the resume → profile draft.
- **Sheets API**: 300 req/min/project, 60 read/write per user/min. Each log uses 2 Sheets calls.
