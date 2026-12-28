# Architecture

How [JobFilter](../README.md) is put together. For installation, usage and troubleshooting, see [SETUP.md](SETUP.md).

## File structure

```
chrome-extension/
├── manifest.json      # MV3 manifest, OAuth client ID, host permissions
├── background.js      # service worker: message router, verdict cache, Check JD / Scan / Log, remote fetch allowlist
├── gemini.js          # Gemini generateContent client (Check JD, Log job, resume → profile draft)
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
├── docs/              # this file, SETUP.md, screenshot
└── README.md
```

## Feature details

- **List scanning** on GitHub job lists (SimplifyJobs and similar README tables), NUWorks (Symplicity), LinkedIn job search, Jobright and Handshake. Descriptions come from each site's own data source using your existing login where the site needs one — Simplify job pages, the NUWorks and Handshake internal APIs, LinkedIn's public job-posting endpoint, Jobright's page data — plus the public Greenhouse / Lever / Ashby APIs for list rows that link straight to an ATS.
- **List screening with Gemini Decision 1** (`gemini-decision-1`): one request per job answers a fixed set of yes/no and choice questions; each answer comes back as a probability, so borderline jobs are marked **?** instead of guessed.
- **Only the parts that matter are sent**: each site adapter picks the structured fields and sections the rules need, and `condense.js` drops boilerplate (about us, benefits, EEO, application text) while always keeping every work-authorization, sponsorship, citizenship, clearance, experience, pay and location sentence. A typical job is ~2–3K characters instead of the full page.
- **Page text never includes application forms** — Check JD scrapes only the posting (Greenhouse, Lever, Ashby, Workday, iCIMS, LinkedIn, NUWorks extractors), never form fields or autofilled values.
- **Candidate profile instead of a resume**: a short text describing your target lanes, what's not a fit, level, work authorization and experience. Editable in Options; can be drafted from a resume PDF.
- **Verdict cache**: every list-scan verdict is saved per job, so revisiting a list marks known jobs instantly at no API cost. Verdicts are tied to the profile and rules version — editing the profile re-screens on the next scan.
- **Show only Apply** hides skip rows on the page.
- **Pacing**: all list-scan calls go through one global limiter that stays under the free-tier limits and waits (with a countdown in the overlay) instead of failing. **Check this JD** calls Flash-Lite directly.
- Floating overlay on every page; draggable, position persisted. Visibility is per-tab — clicking the toolbar icon toggles the overlay on the active tab only.
- Site-aware DOM scraping for single job pages (LinkedIn, Workday, Greenhouse, Lever, iCIMS, Symplicity) with a generic fallback; Greenhouse embeds are fetched through the public boards API.
- Sheets append targets a named Sheets-native Table, resolved to its current A1 range, with `insertDataOption=INSERT_ROWS`.
- Robust against extension reloads and SPA re-renders — marks are re-applied when the host page redraws, and an orphaned content script shows a clear "refresh this page" message. Hard timeouts on every action.

## Screening rules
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

## Configuration / storage schema

`chrome.storage.local`:

```js
{
  geminiApiKey: "string",
  geminiModel: "string",            // optional; Check JD, logging + resume draft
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

## Architecture notes

- **No build step.** Plain MV3 — the folder loads directly via `chrome://extensions → Load unpacked`.
- **Service worker** (`background.js`) makes the cross-origin calls for scanning, checking and logging: Gemini, Sheets, and an allowlisted remote fetch for job data (Simplify, Greenhouse, Lever, Ashby — exact hosts, redirects re-checked). The Decisions API key is sent in the `x-goog-api-key` header; Sheets uses an OAuth token from `chrome.identity.getAuthToken`. The resume draft calls Gemini from the options page instead.
- **Rate limiting** (`decision.js`): one limiter for all tabs keeps a rolling minute under 47,500 tokens and 180 requests, at most 4 requests in flight, and a daily cap under 10,000 requests. Token use is estimated before each call and corrected from the response's usage. 429s back off 8 s / 20 s / 45 s; timeouts, network errors and 5xx retry after 1 s / 3 s; a bad key, missing model, or exhausted daily quota stops the scan with a clear message.
- **Site adapters** (`sites/*.js`) each implement `matches(url)`, `listJobs()` (synchronous, DOM order) and `fetchJd(job, {signal})`. They register into a shared registry that `content.js` reads; adding a site means adding one file, listing it in `manifest.json` and in `CONTENT_SCRIPT_FILES` in `background.js`, and adding its host to `SCAN_HOSTS` in `content.js`.
- **Content script** (`content.js`) is a single IIFE with a `window.__jfOverlayInjected` guard. Page marks live in memory keyed by job, and a throttled MutationObserver re-applies them when the host page re-renders. The observer and URL polling only run on the supported job sites.
- **Overlay visibility is per-tab.** A toolbar click injects the content scripts if needed and sends one `{ type: 'TOGGLE' }` to the active tab.
