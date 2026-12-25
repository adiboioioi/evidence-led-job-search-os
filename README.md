# Evidence-Led Job Search OS (Agent Skills + Google Apps Script)

An open-source, resource-efficient hybrid job-search operating system combining:

1. **Evidence-Led Job Search Skills (`skills/`)** — reusable `SKILL.md` instructions implementing a candid, case-board job search methodology (audit resumes without flattery, build multi-lane resumes, filter ghost jobs and broken portals, lateralize experience honestly, and track evidence, fit, risks, and next actions).
2. **Modular Google Apps Script Backend (`gas/`)** — runs routine deterministic Gmail ingestion, 7-day overlap deduplication, official vacancy URL monitoring (304 ETag caching), and validated Google Sheets updates **without spending AI tokens on routine work**.
3. **Private Sheets-Based AI Queue Handoff** — ambiguous emails and material vacancy changes land in a private Automation State spreadsheet (`Queue` tab). Your AI coding agent (Antigravity, Claude Code, Codex, etc.) or optional Gemini API submits structured proposals that must pass deterministic validation and post-write verification before touching your tracker.

## Safety & Privacy Guarantees

- **Zero outbound actions**: never sends emails, submits applications, completes assessments, or contacts employers.
- **Read-only Gmail ingestion by default**: manifest requests `gmail.readonly` only (optional Careers label updates require separate explicit opt-in and `gmail.modify`).
- **Dry-run by default**: `DRY_RUN=true`, `ALLOW_LIVE_WRITES=false`, `ALLOW_TRIGGER_INSTALL=false`, `GEMINI_ENABLED=false`.
- **Token redaction & formula-injection defense**: strips private assessment tokens, signed URL params, JWTs, and OTPs before logging or queueing; rejects leading `=`, `+`, `-`, `@` formula strings.
- **No public webhooks**: agent-to-Apps-Script handoff happens strictly through your private Google Sheet.

## Repository Layout

```text
evidence-led-job-search-os/
├── skills/
│   ├── evidence-led-job-search/SKILL.md   # Case-board job search & resume audit skill
│   └── recruitment-tracker/SKILL.md       # Gmail-to-Sheets sync & queue handoff skill
├── gas/
│   ├── appsscript.json                    # V8 manifest with Gmail Advanced Service v1
│   ├── Config.gs                          # ScriptProperties-driven config (no hardcoded IDs)
│   ├── Gmail.gs                           # Incremental Gmail API v1, pagination, dedup, label gate
│   ├── Queue.gs                           # State tabs, verified checkpoint guard, Sheets handoff
│   ├── Sheets.gs                          # Targeted reads, deterministic validation, post-write verify
│   ├── Vacancies.gs                       # Official URL monitor, 304 ETag cache, material diff
│   ├── AI.gs                              # Optional Gemini structured-JSON processor (off by default)
│   ├── Scheduler.gs                       # Locking, orchestration, approval-gated triggers
│   ├── Tests.gs                           # Mocked regression suite with synthetic fixtures
│   └── run-tests-local.js                 # Local Node.js test runner
├── templates/
│   ├── candidate-profile.example.md       # Copy to candidate-profile.md (gitignored)
│   ├── board-template.csv                 # Import as "Board" tab in your tracker Sheet
│   └── research-template.csv              # Import as "Research" tab in your tracker Sheet
├── SETUP.md                               # Step-by-step deployment & configuration guide
└── LICENSE                                # MIT
```

## Quick Start

1. Copy `templates/candidate-profile.example.md` to `candidate-profile.md` (gitignored) and fill in your real background, location, pay targets, and resume lanes.
2. Create two private Google Sheets:
   - **Application Tracker** (import `templates/board-template.csv` as `Board` and `templates/research-template.csv` as `Research`).
   - **Automation State** (blank sheet; Apps Script auto-provisions `Config`, `Processed`, `Queue`, `VacancyCache`, `RunLog`, and `Dashboard`).
3. Run the local mocked test suite to verify the Apps Script code:
   ```bash
   node gas/run-tests-local.js
   ```
4. Follow [SETUP.md](SETUP.md) to push `gas/` to Google Apps Script, set Script Properties, and run your first dry run before enabling live writes or triggers.
