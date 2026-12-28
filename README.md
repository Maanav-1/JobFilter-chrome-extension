# JobFilter

A Chrome extension (Manifest V3) that screens job postings against your own profile, marks whole job lists as apply, skip or unsure, and logs applications to a Google Sheet. It is a personal tool, built around internship, co-op and new-grad roles in software, data and ML.

![JobFilter overlay next to an internship table with green, red and orange marks on each role](docs/screenshot.png)

*The real extension running on a sample page. Companies, job descriptions and model answers are made-up sample data.*

## What it does

Click the toolbar icon and a small draggable overlay opens on the current page.

- **Scan next 20** takes the next 20 unchecked jobs on a list page, fetches each description in the background without opening tabs, and marks the row: ✓ apply, ✗ skip, ? unsure, ! couldn't be read. Hover a mark for the reason.
- **Show only Apply** hides the rows marked skip.
- **Check this JD** screens the single job you are viewing and gives a one-line reason.
- **Log intern / Log full-time** reads the company, title and notes from the page and adds a row to a named table in your Google Sheet.

List scanning works on GitHub internship tables (SimplifyJobs style), NUWorks, LinkedIn job search, Jobright and Handshake.

## How it works

This is what **Scan next 20** does for each job:

```mermaid
flowchart TB
  A["Read the job list<br/>sites/*.js"] --> B{"Saved verdict or<br/>obvious title?"}
  B -- no --> C["Fetch the description (sites/*.js)<br/>and shorten it (condense.js)"]
  C --> D["Rate limiter + Gemini<br/>decision.js"]
  D --> E["Probabilities to verdict<br/>screen.js"]
  B -- yes --> F["Mark the row"]
  E --> F
```

- **Probabilities instead of a yes/no.** Each scanned job is one request to Gemini Decision 1 with a fixed set of questions: nine blocker rules, the type of role, and whether it is entry level. Any blocker at 0.70 or above is a skip and 0.40 to 0.70 is unsure, so borderline jobs are flagged for a human to read. The rules and thresholds are in `screen.js`.
- **Less text per job.** `condense.js` drops company blurbs, benefits and EEO text but keeps sentences about sponsorship, citizenship, clearance, experience, pay and location. A typical job goes out as about 2,000 to 3,000 characters.
- **No wasted calls.** Clear title mismatches such as "Senior ..." are skipped without calling the model. Verdicts are saved in IndexedDB and tied to a hash of the profile plus a rules version, so editing either one triggers a re-screen.
- **One limiter for all tabs.** `decision.js` keeps a rolling one-minute window of tokens and requests, allows four requests at a time, corrects its token estimates from real usage, and waits instead of failing when the per-minute limit is reached.
- **One file per site.** Each adapter implements `matches`, `listJobs` and `fetchJd`. Marks are put back when a single-page app redraws its list.

More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): file map, all screening rules, storage schema and design notes.

## Stack

Plain JavaScript, HTML and CSS with no build step and no runtime dependencies. Gemini Decision 1 for list scans, Gemini Flash-Lite for single-page checks and logging, and the Google Sheets API through `chrome.identity`.

## Run it

1. Clone the repo, open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and select the folder.
2. Create a key in [Google AI Studio](https://aistudio.google.com/app/apikey) and paste it into the extension's **Options** page.
3. Edit the **Candidate profile** in Options. It ships with a default; you can also draft one from a resume PDF.
4. Open a supported job list, click the toolbar icon, then **Scan next 20**.

That is enough for screening. Logging to Sheets also needs your own Google OAuth client ID in `manifest.json` and a Google Sheet. [docs/SETUP.md](docs/SETUP.md) covers that step by step, along with troubleshooting and API quotas.

## Limits

- The verdict is a model's reading of the posting. Treat it as a way to decide what to open first, not as a final answer.
- The adapters depend on each site's page structure and internal APIs, so a redesign can break one until it is updated.
- On the free tier a batch of 20 usually takes one to two minutes.
- The rules are specific: entry-level roles, US locations, and postings that exclude F-1 / OPT / CPT count as a skip. For a different search, edit `screen.js` as well as the profile.
- There are no automated tests, and it is not on the Chrome Web Store.
