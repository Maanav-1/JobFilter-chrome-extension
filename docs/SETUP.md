# Setup, usage and troubleshooting

Full setup for [JobFilter](../README.md). For how it works inside, see [ARCHITECTURE.md](ARCHITECTURE.md).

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
   - **Intern table name** and **Full-time table name** — must match the Sheets-native Table names (upper or lower case does not matter). Leave blank to add rows to columns A to F of the first tab
3. Save.
4. Review the **Candidate profile**. It starts with a default; edit it, or drop a resume PDF into **Draft profile from resume** to generate a draft, review it, then **Save profile**.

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

### Log intern / Log full-time
1. Gemini extracts `{company, title, notes}` from the page.
2. JobFilter authenticates with Google (first time only — token is cached after).
3. The named Table is resolved via `GET /v4/spreadsheets/{id}?fields=sheets(properties(title),tables)`.
4. The row `[company, title, today (MM/DD/YYYY), "Applied", url, notes]` is inserted at the table's lower boundary.
5. Confirmation card shows the target cell, e.g. `'2026'!A12:F12`. Auto-clears after 10s.

The skip, unsure and apply rules are listed in [ARCHITECTURE.md](ARCHITECTURE.md#screening-rules).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Access blocked: JobFilter has not completed verification` | OAuth consent screen is in Testing mode and your account isn't a test user | Google Cloud → OAuth consent screen → add your email under Test users |
| Scan section doesn't appear | Not on a supported list page, or the list hasn't loaded yet | Open the job search / list view (not a single job page) and wait for results |
| Many **!** marks on NUWorks / Handshake | Signed out of the site | Sign in again on that tab, then scan |
| "Daily Gemini Decision limit reached" | The extension stops at 9,800 requests a day, just under the free tier's 10,000 | Wait for midnight Pacific. With billing enabled, also raise `DECISION_DAILY_CAP` in `decision.js` |
| "Waiting for rate limit…" during a scan | Normal pacing under the per-minute token limit | Nothing to do |
| `models/<name> is not found for API version v1beta` | Wrong Gemini model ID in Options | Leave the model blank in Options to use the default |
| `Table "Table3" not found` | Table name doesn't match | Use one of the names listed in the error |
| Spinner hangs / "refresh this page" | Content script orphaned by an extension reload | Refresh the tab |
| `Google sign-in failed` | OAuth token expired / revoked | `chrome://extensions` → reload the extension, then log again to re-consent |

To clear a stuck token, run this in the extension service worker console (`chrome://extensions` → JobFilter → "service worker"):
```js
chrome.identity.clearAllCachedAuthTokens(() => console.log('cleared'))
```

## API quotas

- **Gemini Decision 1 (free tier, per project)**: 200 requests/min, 50,000 tokens/min, 10,000 requests/day. One request per screened job (~2K input tokens after condensing; only input is billed). The limiter stays under these automatically.
- **Gemini Flash-Lite**: used for Check this JD, Log intern / Log full-time, and the resume → profile draft.
- **Sheets API**: 300 req/min/project, 60 read/write per user/min. Each log uses 2 Sheets calls.
