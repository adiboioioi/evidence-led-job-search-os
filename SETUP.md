# Setup & Deployment Guide

## 1. Prepare Your Private Spreadsheets

Create two **private** Google Sheets in your Google Drive:

1. **Application Tracker**:
   - Create a `Board` tab and import `templates/board-template.csv` as row 1.
   - Create a `Research` tab and import `templates/research-template.csv` as row 1.
   - Copy its spreadsheet ID (`TRACKER_SPREADSHEET_ID`).
2. **Automation State**:
   - Create a blank spreadsheet (Apps Script will provision `Config`, `Processed`, `Queue`, `VacancyCache`, `RunLog`, and `Dashboard`).
   - Copy its spreadsheet ID (`STATE_SPREADSHEET_ID`).

## 2. Deploy `gas/` to Google Apps Script

### Via `clasp`
```bash
npm install -g @google/clasp
clasp login
cd gas
clasp create --type standalone --title "Evidence-Led Job Search Automation"
clasp push
```

### Or Browser-Assisted Setup (AI Agent)
If `clasp` is not installed and your agent has a browser tool (e.g., Antigravity's browser subagent):
1. Ask your agent to request browser access to [script.google.com](https://script.google.com).
2. Sign in to your Google account yourself when prompted (the agent pauses and never enters credentials).
3. The agent creates or opens your Apps Script project, enables `appsscript.json`, sets Script Properties (`DRY_RUN=true` and all safety gates locked), copies all `gas/` files, and saves.
4. Approve the one-time Google OAuth consent screen (`Review permissions` → `Allow`) yourself when the first function runs.
5. The agent executes `initializeAutomationState()`, `runAllTests()`, and `runGmailPipeline()` and stops after reporting the dry-run results.

### Or Manual Copy
1. Open [script.google.com](https://script.google.com) → **New project**.
2. In **Project Settings**, enable **Show "appsscript.json" manifest file in editor**.
3. Copy `gas/appsscript.json` (set `timeZone` to your local IANA timezone, e.g. `Europe/London` or `America/New_York`) and all `gas/*.gs` files.

## 3. Configure Script Properties (Safe Defaults)

In **Project Settings → Script Properties**, add:

| Property | Initial Value | Purpose |
| --- | --- | --- |
| `STATE_SPREADSHEET_ID` | `<your state sheet ID>` | Private automation state & dashboard |
| `TRACKER_SPREADSHEET_ID` | `<your tracker sheet ID>` | Private `Board` + `Research` tracker |
| `REPORTING_TIMEZONE` | `UTC` (or your IANA TZ) | Reporting timezone (source timezones retained) |
| `DRY_RUN` | `true` | Keeps production trackers, `Processed`, and checkpoints untouched |
| `ALLOW_LIVE_WRITES` | `false` | Blocks live writes until dry-run approval |
| `ALLOW_TRIGGER_INSTALL` | `false` | Blocks `installTriggers()` until approved |
| `ALLOW_GMAIL_LABEL_WRITES` | `false` | Keeps Gmail ingestion strictly `gmail.readonly` |
| `AI_MODE` | `AGENT_QUEUE` | Uses private Sheets handoff to any AI agent (`ANTIGRAVITY_QUEUE` also accepted) |
| `GEMINI_ENABLED` | `false` | Disables direct Gemini API calls |

## 4. Initialize, Test & Dry-Run

1. Run `initializeAutomationState()` to provision all state tabs and `Dashboard`.
2. Run `runAllTests()` and confirm all mocked tests pass.
3. Run `runGmailPipeline()` with `DRY_RUN=true` and inspect `RunLog` + Execution Log.

## 5. Staged Live Activation (Only After Approving Dry-Run)

1. Set `DRY_RUN=false` and `ALLOW_LIVE_WRITES=true`. Run `runGmailPipeline()` once manually and verify `Queue`, `Processed`, and `Config`.
2. Process any `PENDING` items in `Queue` with your AI agent using `skills/recruitment-tracker/SKILL.md` and `skills/evidence-led-job-search/SKILL.md`, then run `runQueueProcessor()`.
3. When ready for unattended runs, set `ALLOW_TRIGGER_INSTALL=true` and run `installTriggers()` once. Run `removeAllTriggers()` anytime to stop all managed triggers.
4. Optional direct Gemini API: set `GEMINI_API_KEY`, `AI_MODE=GEMINI_API`, and `GEMINI_ENABLED=true`. Never called when `Queue` is empty.
