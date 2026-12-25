<div align="center">

# Evidence-Led Job Search OS

**Run a zero-fluff, evidence-led job search without burning AI tokens on routine inbox noise.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Runtime: Google Apps Script V8](https://img.shields.io/badge/Runtime-Google%20Apps%20Script%20V8-4285F4.svg)](gas/appsscript.json)
[![Gmail Scope: Read-Only](https://img.shields.io/badge/Gmail-Read--Only%20Default-34A853.svg)](gas/appsscript.json)
[![Tests: 24/24 Passing](https://img.shields.io/badge/Tests-24%2F24%20Passing-brightgreen.svg)](gas/Tests.gs)

[Get Started](#get-started) · [How It Works](#how-it-works) · [Key Features](#key-features) · [Skills](#skills-included) · [Safety Model](#safety--privacy-model)

</div>

---

Most job-search automations either spam LLM calls over every newsletter in your inbox or risk overwriting your manual notes with hallucinated status changes.

**Evidence-Led Job Search OS** splits the work cleanly:
- **Google Apps Script** runs all routine deterministic operations for free — incremental Gmail API ingestion, 7-day overlap deduplication, metadata-first noise dropping, official vacancy 304 ETag caching, and post-write cell verification.
- **AI Agent Skills** (`SKILL.md`) handle high-judgment work only — candid resume audits, multi-lane application strategy, ghost-job filtering, and triaging ambiguous emails via a **private Google Sheets queue** (no public webhooks, no wasted tokens).

| | Ad-Hoc LLM Prompting | Evidence-Led Job Search OS |
| --- | --- | --- |
| **Inbox noise** | Re-reads newsletters & duplicates every run | Dropped at metadata stage (`0` body reads, `0` AI tokens) |
| **Ambiguous matches** | Guesses wrong row or duplicates entries | Queued with `rowHash` & candidates for structured review |
| **Tracker safety** | Can overwrite manual notes or formulas | Targeted cell writes + optimistic concurrency + post-write verify |
| **Vacancy checks** | Re-scrapes full pages repeatedly | Conditional `ETag` / `Last-Modified` (`304`) caching on official URLs |
| **Credentials & tokens** | Risk of leaking invite links into logs | Automatic redaction of assessment tokens, JWTs, OTPs & signed URLs |

---

## Get Started

### 1. Clone the repository

**macOS / Linux:**
```bash
git clone https://github.com/adiboioioi/evidence-led-job-search-os.git
cd evidence-led-job-search-os
```

**Windows (PowerShell):**
```powershell
git clone https://github.com/adiboioioi/evidence-led-job-search-os.git
cd evidence-led-job-search-os
```

### 2. Run the local test suite

Verify all 24 mocked regression tests pass locally with zero cloud setup (requires Node.js):

```bash
node gas/run-tests-local.js
```

### 3. Install the agent skills & attach your resume

Copy `skills/` into your agent's skills directory (works with Antigravity, Claude Code, Codex, and any Agent Skills-compatible client):

| Agent | Skills Directory |
| --- | --- |
| **Antigravity / Shared** | `~/.agents/skills/` |
| **Claude Code** | `~/.claude/skills/` |
| **Codex** | `~/.codex/skills/` |

**macOS / Linux (example for `~/.agents/skills/`):**
```bash
cp -r skills/evidence-led-job-search skills/recruitment-tracker ~/.agents/skills/
```

**Windows (PowerShell):**
```powershell
Copy-Item -Recurse skills\evidence-led-job-search, skills\recruitment-tracker "$HOME\.agents\skills\"
```

No manual template editing required — start a chat with your agent, attach your resume (plus any cover letters or portfolio links), and say:

> *"Use evidence-led-job-search to audit my resume, set up my profile and tracker sheets, and start my job search."*

The agent will automatically ask only for missing preferences (location, availability, work rights, timezone), generate your gitignored `candidate-profile.md`, and provision your private `Board` + `Research` and `Automation State` Google Sheets.

### 4. Optional: deploy background Apps Script (`gas/`)

Want zero-token 4-hour Gmail sync and daily 304 ETag vacancy monitoring? Ask your agent to deploy `gas/` (or push it yourself via `clasp` — see [SETUP.md](SETUP.md)):
```bash
npm i -g @google/clasp
clasp login
cd gas
clasp create --type standalone --title "Evidence-Led Job Search OS"
clasp push
```
Set `STATE_SPREADSHEET_ID` and `TRACKER_SPREADSHEET_ID` in Apps Script **Project Settings → Script Properties**, then run `initializeAutomationState()`, `runAllTests()`, and `runGmailPipeline()` in `DRY_RUN=true` before enabling live writes or scheduled triggers.

> **Note:** Live tracker writes, scheduled triggers, Gmail label modifications, and direct Gemini API calls are all **disabled by default**. See [SETUP.md](SETUP.md) for staged activation and pause/removal instructions.

---

## How It Works

```text
  Gmail (readonly) ──▶ Metadata Filter ──▶ 43+ Noise Dropped (0 body reads, 0 AI)
                             │
                             ▼ (kept mail, sent follow-ups, job alerts)
                     Deterministic Matcher + Historical Evidence Dedup
                        ├── Already recorded ──▶ VERIFIED_COMPLETE (no duplicate note)
                        ├── Unambiguous      ──▶ Validate ──▶ Write ──▶ Re-Read Verify
                        └── Ambiguous/Alert  ──▶ Private Queue Sheet (INGESTED_QUEUED)
                                                        │
                                                        ▼
                                       AI Agent (Antigravity / Codex / Claude)
                                       reads Queue ──▶ writes PROPOSAL_SUBMITTED
                                                        │
                                                        ▼
                                       Apps Script runQueueProcessor()
                                       validates ──▶ writes ──▶ verifies ──▶ VERIFIED_DONE
                                                        │
                                                        ▼
                                       Advance GMAIL_VERIFIED_CHECKPOINT_ISO
```

1. **Incremental Gmail API v1 Ingestion (`Gmail.gs`)**: Uses `Gmail.Users.Messages.list` with resumable `nextPageToken` pagination and a 7-day overlap window deduplicated by `MessageId`. Drops non-recruitment noise at `format='metadata'` without ever fetching the body.
2. **Deterministic Validation & Concurrency Control (`Sheets.gs`)**: Checks allowed statuses, protects terminal statuses (`Withdrawn`, `Offer`, `Rejected`), blocks formula injection (`=`, `+`, `-`, `@`), redacts private assessment tokens, checks `rowHash` for concurrent manual edits, and re-reads every modified cell post-write.
3. **Private Sheets Queue Handoff (`Queue.gs`)**: Ambiguous emails, job alerts, and material vacancy changes land in your private `Queue` tab. Your AI agent submits structured JSON proposals with evidence; Apps Script validates and verifies them without exposing any public webhook.
4. **Separated Checkpoints & Usage Dashboard (`Queue.gs`, `Scheduler.gs`)**: `GMAIL_INGESTION_CHECKPOINT_ISO` tracks completed scans while `GMAIL_VERIFIED_CHECKPOINT_ISO` advances only when every Gmail-originated queue item (`PENDING`, `IN_PROGRESS`, `RETRY`, `PROPOSAL_SUBMITTED`, `CONFLICT`, `NEEDS_REVIEW`, `DEAD_LETTER`) reaches `VERIFIED_DONE`.

---

## Key Features

- **Zero AI on Routine Work**: Deterministic filtering, deduplication, and caching run inside Google Apps Script on the free tier.
- **Evidence-Led Case Board**: Built around candid resume auditing, multi-lane resume tracks, honest lateralizing without fabrication, and ghost-job/broken-portal filtering.
- **Historical Evidence Deduplication**: Matches embedded rich-text Gmail links, message/thread IDs, dates, and existing manual notes so historical overlap never creates duplicate notes with different wording.
- **Official Vacancy Monitoring**: Tracks official employer URLs from `Research` with conditional `If-None-Match` / `If-Modified-Since` (`304`) caching and material-change detection.
- **Optional Gemini API**: Disabled by default (`AI_MODE=AGENT_QUEUE`, `GEMINI_ENABLED=false`). Never calls the model when `Queue` is empty; strictly enforces per-run request and token caps.
- **Built-In Usage & Safety Dashboard**: Auto-provisioned `Dashboard` tab with live Google Sheets formulas tracking runs, noise drops, 304 cache hits, queue health, token spend, and errors.

---

## Skills Included

| Skill | Purpose |
| --- | --- |
| [`skills/evidence-led-job-search/SKILL.md`](skills/evidence-led-job-search/SKILL.md) | Candid resume/cover-letter audit, multi-lane strategy, official vacancy verification, ghost-job filtering, and case-board tracking. |
| [`skills/recruitment-tracker/SKILL.md`](skills/recruitment-tracker/SKILL.md) | Gmail-to-Sheets sync, private-Sheets queue handoff protocol, explicit-evidence status rules, and 72-hour deadline reporting. |

---

## Safety & Privacy Model

| Setting | Default | Effect |
| --- | --- | --- |
| `DRY_RUN` | `true` | Logs proposals without committing `Processed`, `Queue`, checkpoints, or tracker writes |
| `ALLOW_LIVE_WRITES` | `false` | Second interlock required before any production sheet write |
| `ALLOW_TRIGGER_INSTALL` | `false` | Blocks `installTriggers()` until dry-run approval |
| `ALLOW_GMAIL_LABEL_WRITES` | `false` | Keeps Gmail strictly `gmail.readonly` (no `gmail.modify` or `gmail.send` scopes) |
| `AI_MODE` | `AGENT_QUEUE` | Routes ambiguous items to your AI agent via private `Queue` tab (`ANTIGRAVITY_QUEUE` also supported as alias) |
| `GEMINI_ENABLED` | `false` | Zero paid Gemini API calls unless explicitly enabled |

---

## Project Structure

```text
evidence-led-job-search-os/
├── skills/
│   ├── evidence-led-job-search/SKILL.md
│   └── recruitment-tracker/SKILL.md
├── gas/
│   ├── appsscript.json        # V8 manifest + Gmail Advanced Service v1 (gmail.readonly)
│   ├── Config.gs              # ScriptProperties config, limits, redaction, guardrails
│   ├── Gmail.gs               # Advanced Gmail API v1, pagination, dedup, label gate
│   ├── Queue.gs               # State tabs, checkpoint guard, private Sheets handoff
│   ├── Sheets.gs              # Targeted reads, deterministic validation, post-write verify
│   ├── Vacancies.gs           # Official URL monitor, 304 ETag cache, material diff
│   ├── AI.gs                  # Optional Gemini structured-JSON processor
│   ├── Scheduler.gs           # ScriptLock orchestration & approval-gated triggers
│   ├── Tests.gs               # 24 synthetic mocked regression tests
│   └── run-tests-local.js     # Local Node.js VM test runner
├── templates/
│   ├── candidate-profile.example.md
│   ├── board-template.csv
│   └── research-template.csv
├── SETUP.md
└── LICENSE
```

## License

[MIT](LICENSE)
