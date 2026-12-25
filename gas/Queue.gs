/**
 * Queue.gs — Persistent queue, processed message IDs, retry handling,
 * Antigravity handoff protocol, checkpoints, run/audit logging, and dashboard
 * reconciled directly with the existing Recruitment Automation State spreadsheet tabs:
 *
 *   - Config        (checkpoints, ingestion pagination cursor, runtime metadata)
 *   - Processed     (committed LIVE processed Gmail message IDs; never written in DRY_RUN)
 *   - Queue         (pending/acknowledged/retry/dead-letter/verified handoff items)
 *   - VacancyCache  (official URL ETag / Last-Modified / content hash cache)
 *   - RunLog        (unified RUN_SUMMARY metrics + AUDIT_EVENT records)
 *   - Dashboard     (formula-driven usage & safety monitoring dashboard)
 *
 * Never deletes existing data or creates duplicate-purpose tabs.
 */

var STATE_SHEET_SCHEMAS = Object.freeze({
  Config: ['Key', 'Value', 'UpdatedAt', 'Notes'],
  Processed: [
    'MessageId',
    'ThreadId',
    'MessageDateUtc',
    'SourceTimezone',
    'Status',
    'Outcome',
    'TrackerKey',
    'LeadId',
    'ProcessedAt'
  ],
  Queue: [
    'QueueId',
    'ItemType',
    'TrackerKey',
    'SourceId',
    'Fingerprint',
    'Status',
    'Attempts',
    'NextRetryAt',
    'AcknowledgedBy',
    'AcknowledgedAt',
    'SanitizedContextJson',
    'ProposedPatchJson',
    'EvidenceJson',
    'ValidationStatus',
    'VerificationStatus',
    'ErrorMessage',
    'CreatedAt',
    'UpdatedAt'
  ],
  VacancyCache: [
    'UrlHash',
    'TrackerKey',
    'LeadId',
    'Url',
    'Etag',
    'LastModified',
    'ContentHash',
    'HttpStatus',
    'AvailabilitySignal',
    'LastCheckedAt',
    'LastChangedAt',
    'ChangeSummary'
  ],
  RunLog: [
    'Timestamp',
    'RunId',
    'RecordType',
    'Pipeline',
    'Mode',
    'TrackerKey',
    'LeadId',
    'SourceId',
    'Action',
    'ValidationStatus',
    'VerificationStatus',
    'GmailMessagesExamined',
    'DuplicatesSkipped',
    'NoiseDropped',
    'QueueEnqueued',
    'QueueProcessed',
    'VacancyFetches',
    'VacancyCacheHits',
    'AiRequests',
    'AiInputTokens',
    'AiOutputTokens',
    'WritesProposed',
    'WritesApplied',
    'WritesVerified',
    'Errors',
    'DurationMs',
    'Details'
  ]
});

/**
 * Opens the existing Recruitment Automation State spreadsheet and reconciles tab headers
 * without deleting existing data or creating duplicate-purpose tabs.
 *
 * @param {Object=} cfg
 * @return {GoogleAppsScript.Spreadsheet.Spreadsheet}
 */
function openStateSpreadsheet(cfg) {
  var config = cfg || getConfig();
  if (!config.STATE_SPREADSHEET_ID) {
    throw new Error('STATE_SPREADSHEET_ID is not configured.');
  }
  var ss = SpreadsheetApp.openById(config.STATE_SPREADSHEET_ID);
  ensureStateSchema_(ss, config);
  return ss;
}

/**
 * Reconciles existing state tabs safely:
 * - Preserves all existing data rows.
 * - Writes header row 1 ONLY if the tab is completely empty (lastRow === 0).
 * - Creates missing tabs only for the canonical 5 state tabs + Dashboard.
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {Object} cfg
 */
function ensureStateSchema_(ss, cfg) {
  var tabNames = Object.keys(STATE_SHEET_SCHEMAS);
  for (var i = 0; i < tabNames.length; i++) {
    var name = tabNames[i];
    var sheet = ss.getSheetByName(name);
    if (!sheet) {
      sheet = ss.insertSheet(name);
    }
    var headers = STATE_SHEET_SCHEMAS[name];
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      if (sheet.setFrozenRows) sheet.setFrozenRows(1);
    }
  }

  var dashName = (cfg && cfg.STATE_TABS && cfg.STATE_TABS.DASHBOARD) || 'Dashboard';
  var dash = ss.getSheetByName(dashName);
  if (!dash) {
    dash = ss.insertSheet(dashName);
  }
  if (dash.getLastRow() === 0) {
    setupUsageDashboard_(dash, cfg || getConfig());
  }
}

/**
 * Provisions a formula-driven Usage Monitoring Dashboard reading from Config, Queue, Processed, and RunLog.
 * @param {GoogleAppsScript.Spreadsheet.Sheet} dash
 * @param {Object} cfg
 */
function setupUsageDashboard_(dash, cfg) {
  var rows = [
    ['Recruitment Automation — Usage & Safety Dashboard', '', '', '', ''],
    ['Timezone: Europe/London (source timezones preserved). Reads live from Config, Queue, Processed, VacancyCache, RunLog.', '', '', '', ''],
    ['', '', '', '', ''],
    ['System Status', 'Value', 'Budget / Policy', 'State', 'Notes'],
    ['Dry-Run Mode', cfg.DRY_RUN ? 'TRUE (Safe)' : 'FALSE (Live)', 'TRUE until approved', '', 'DRY_RUN never commits Processed or checkpoints'],
    ['Live Sheet Writes', cfg.ALLOW_LIVE_WRITES ? 'ENABLED' : 'BLOCKED', 'FALSE until approved', '', 'Controlled via ALLOW_LIVE_WRITES'],
    ['Gmail Label Writes', cfg.ALLOW_GMAIL_LABEL_WRITES ? 'ENABLED' : 'BLOCKED (Read-Only)', 'FALSE until separately approved', '', 'Requires gmail.modify scope when enabled'],
    ['AI Mode', cfg.AI_MODE, 'ANTIGRAVITY_QUEUE', '', 'Gemini API disabled unless GEMINI_ENABLED=true'],
    ['Pending Queue Items', '=COUNTIF(Queue!F2:F,"PENDING")', cfg.QUEUE_BATCH_SIZE + ' / run', '', 'Awaiting Antigravity or optional Gemini'],
    ['In-Progress (Acknowledged)', '=COUNTIF(Queue!F2:F,"IN_PROGRESS")', 'Active handoff', '', 'Claimed by Antigravity'],
    ['Retry / Conflict Items', '=COUNTIF(Queue!F2:F,"RETRY")+COUNTIF(Queue!F2:F,"CONFLICT")', '0 target', '', 'Inspect before advancing live writes'],
    ['Dead-Letter Items', '=COUNTIF(Queue!F2:F,"DEAD_LETTER")', '0 target', '', 'Exceeded max attempts'],
    ['Committed Processed Messages', '=COUNTA(Processed!A2:A)', 'LIVE only', '', '7-day overlap dedup without skipping dry-run'],
    ['', '', '', '', ''],
    ['Resource Usage (RUN_SUMMARY rows)', 'Total', 'Per-Run Cap', 'Target', 'Notes'],
    ['Total Runs', '=COUNTIF(RunLog!C2:C,"RUN_SUMMARY")', '-', '-', ''],
    ['Gmail Messages Examined', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!L2:L)', cfg.GMAIL_MAX_MESSAGES_PER_RUN, '-', 'Advanced Gmail API metadata-first'],
    ['Duplicates Skipped', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!M2:M)', '-', '-', '7-day overlap safe'],
    ['Noise Dropped (Zero Body Read)', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!N2:N)', '-', '-', 'Job alerts preserved separately'],
    ['Queue Items Enqueued', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!O2:O)', '-', '-', 'Ambiguous, job alerts, vacancy changes'],
    ['Queue Items Processed', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!P2:P)', cfg.QUEUE_BATCH_SIZE, '-', 'Antigravity or optional Gemini'],
    ['Vacancy HTTP Fetches', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!Q2:Q)', cfg.MAX_URL_FETCH_PER_RUN, '-', 'Official URLs only'],
    ['Vacancy Cache Hits (304)', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!R2:R)', '-', '-', 'Conditional ETag / Last-Modified'],
    ['Gemini API Requests', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!S2:S)', cfg.MAX_AI_REQUESTS_PER_RUN, '0 when empty', 'Never called with empty queue'],
    ['Gemini Input Tokens', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!T2:T)', cfg.MAX_AI_TOKENS_PER_RUN, '-', 'Token budget cap'],
    ['Gemini Output Tokens', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!U2:U)', cfg.MAX_AI_TOKENS_PER_RUN, '-', 'Structured JSON outputs'],
    ['Writes Proposed', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!V2:V)', '-', '-', 'Dry-run + live'],
    ['Writes Applied (Live)', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!W2:W)', '-', '-', 'Only when DRY_RUN=false'],
    ['Writes Verified Post-Write', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!X2:X)', '-', '=B28', 'Must equal Writes Applied'],
    ['Total Errors', '=SUMIF(RunLog!C2:C,"RUN_SUMMARY",RunLog!Y2:Y)', '-', '0', 'Inspect RunLog AUDIT_EVENT rows']
  ];

  dash.getRange(1, 1, rows.length, 5).setValues(rows);
  if (dash.setFrozenRows) dash.setFrozenRows(4);
}

/**
 * Reads a key from the Config tab.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {string} key
 * @return {string|null}
 */
function getStateValue(ss, key) {
  var sheet = ss.getSheetByName('Config');
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  var values = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0]) === String(key)) {
      return values[i][1] === '' ? null : String(values[i][1]);
    }
  }
  return null;
}

/**
 * Upserts a key/value pair into the Config tab.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {string} key
 * @param {string} value
 * @param {string=} notes
 */
function setStateValue(ss, key, value, notes) {
  var sheet = ss.getSheetByName('Config');
  var lastRow = sheet.getLastRow();
  var nowIso = new Date().toISOString();
  if (lastRow >= 2) {
    var keys = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < keys.length; i++) {
      if (String(keys[i][0]) === String(key)) {
        sheet.getRange(i + 2, 2, 1, 3).setValues([[String(value), nowIso, notes || '']]);
        return;
      }
    }
  }
  sheet.appendRow([String(key), String(value), nowIso, notes || '']);
}

/**
 * Advances a verified completion checkpoint ONLY when:
 * - Not in dry-run mode
 * - Complete review window finished all pages
 * - All required writes and verifications succeeded
 * Uses run-start UTC timestamp (never completion time) per recruitment-tracker/SKILL.md.
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {string} checkpointKey
 * @param {string} runStartIso
 * @param {boolean} verifiedComplete
 * @param {Object=} cfg
 * @param {string=} notes
 * @return {boolean}
 */
function advanceCheckpointIfVerified(ss, checkpointKey, runStartIso, verifiedComplete, cfg, notes) {
  var config = cfg || getConfig();
  if (config.DRY_RUN || !verifiedComplete || !runStartIso) {
    return false;
  }
  var current = getStateValue(ss, checkpointKey);
  if (current && new Date(runStartIso).getTime() < new Date(current).getTime()) {
    return false;
  }
  setStateValue(ss, checkpointKey, runStartIso, notes || 'Verified full-window checkpoint advance');
  return true;
}

var GMAIL_QUEUE_ITEM_TYPES = Object.freeze([
  'GMAIL_TRIAGE',
  'GMAIL_PATCH_REVIEW',
  'JOB_ALERT_REVIEW',
  'GMAIL_EVENT'
]);

var UNRESOLVED_QUEUE_STATUSES = Object.freeze([
  'PENDING',
  'IN_PROGRESS',
  'RETRY',
  'PROPOSAL_SUBMITTED',
  'CONFLICT',
  'NEEDS_REVIEW',
  'DEAD_LETTER'
]);

/**
 * Counts all unresolved Gmail-originated Queue items within the target checkpoint window.
 * Covers PENDING, IN_PROGRESS, RETRY (including future retries), PROPOSAL_SUBMITTED,
 * CONFLICT, NEEDS_REVIEW, and DEAD_LETTER.
 * Excludes non-Gmail items (e.g., VACANCY_CHANGE) so vacancy monitoring never blocks Gmail completion.
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {string=} targetCheckpointIso Optional upper bound UTC ISO timestamp
 * @return {{count: number, earliestUnresolvedIso: string|null, items: Array<Object>}}
 */
function countUnresolvedGmailQueueItems(ss, targetCheckpointIso) {
  var sheet = ss.getSheetByName('Queue');
  var lastRow = sheet.getLastRow();
  var out = { count: 0, earliestUnresolvedIso: null, items: [] };
  if (lastRow < 2) return out;

  var targetMs = targetCheckpointIso ? new Date(targetCheckpointIso).getTime() : NaN;
  var rows = sheet.getRange(2, 1, lastRow - 1, 18).getValues();

  for (var i = 0; i < rows.length; i++) {
    var itemType = String(rows[i][1] || '').trim();
    if (GMAIL_QUEUE_ITEM_TYPES.indexOf(itemType) === -1) continue;

    var status = String(rows[i][5] || '').trim();
    if (UNRESOLVED_QUEUE_STATUSES.indexOf(status) === -1) continue;

    var ctx = safeJsonParse_(rows[i][10], {});
    var itemIso = (ctx && ctx.eventDateUtc) ? String(ctx.eventDateUtc) : String(rows[i][16] || '');
    var itemMs = itemIso ? new Date(itemIso).getTime() : NaN;

    // Include item if it falls within the checkpoint window (or if timestamp is unavailable -> fail safe)
    if (!isNaN(targetMs) && !isNaN(itemMs) && itemMs > targetMs) {
      continue;
    }

    out.count++;
    out.items.push({
      queueId: String(rows[i][0] || ''),
      itemType: itemType,
      sourceId: String(rows[i][3] || ''),
      status: status,
      itemIso: itemIso
    });

    if (!isNaN(itemMs)) {
      if (!out.earliestUnresolvedIso || itemMs < new Date(out.earliestUnresolvedIso).getTime()) {
        out.earliestUnresolvedIso = new Date(itemMs).toISOString();
      }
    }
  }

  return out;
}

/**
 * Reconciles and repairs GMAIL_VERIFIED_CHECKPOINT_ISO using verified processing history
 * without deleting existing queue items, processed IDs, or audit records.
 *
 * - If GMAIL_VERIFIED_CHECKPOINT_ISO was prematurely advanced while unresolved Gmail queue items
 *   exist within its window, rolls it back to the latest safe verified boundary (or clears it to '')
 *   and logs a CHECKPOINT_REPAIRED audit event.
 * - If ingestion is complete (no active pagination cursor) and zero unresolved Gmail queue items
 *   remain within GMAIL_INGESTION_CHECKPOINT_ISO, advances GMAIL_VERIFIED_CHECKPOINT_ISO.
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {Object=} cfg
 * @param {Object=} options { runId, targetCheckpointIso }
 * @return {{action: string, verifiedCheckpointIso: string|null, unresolvedCount: number, repaired: boolean, advanced: boolean}}
 */
function reconcileGmailVerifiedCheckpoint(ss, cfg, options) {
  var config = cfg || getConfig();
  var opts = options || {};
  var runId = opts.runId || ('CP-RECONCILE-' + Date.now());
  if (config.DRY_RUN) {
    return {
      action: 'DRY_RUN_NO_OP',
      verifiedCheckpointIso: getStateValue(ss, GMAIL_VERIFIED_CHECKPOINT_KEY),
      unresolvedCount: countUnresolvedGmailQueueItems(ss).count,
      repaired: false,
      advanced: false
    };
  }

  var savedCursor = safeJsonParse_(getStateValue(ss, GMAIL_INGESTION_STATE_KEY), null);
  var ingestionInProgress = Boolean(savedCursor && savedCursor.nextPageToken);
  var ingestionCp = opts.targetCheckpointIso || getStateValue(ss, GMAIL_INGESTION_CHECKPOINT_KEY);
  var currentVerifiedCp = getStateValue(ss, GMAIL_VERIFIED_CHECKPOINT_KEY);

  // 1. Check if current verified checkpoint was prematurely advanced
  if (currentVerifiedCp) {
    var unresolvedAtCurrent = countUnresolvedGmailQueueItems(ss, currentVerifiedCp);
    if (unresolvedAtCurrent.count > 0 || ingestionInProgress) {
      setStateValue(
        ss,
        GMAIL_VERIFIED_CHECKPOINT_KEY,
        '',
        'Repaired premature verified checkpoint (' + runId + '); unresolved Gmail items=' + unresolvedAtCurrent.count
      );
      appendAuditLog(ss, {
        runId: runId,
        pipeline: 'CHECKPOINT_REPAIR',
        mode: 'LIVE',
        action: 'CHECKPOINT_REPAIRED',
        validationStatus: 'PASSED',
        verificationStatus: 'REPAIRED',
        details: 'Cleared premature GMAIL_VERIFIED_CHECKPOINT_ISO (' + currentVerifiedCp + ') due to ' +
          unresolvedAtCurrent.count + ' unresolved Gmail queue item(s): ' +
          unresolvedAtCurrent.items.map(function (it) { return it.queueId + ':' + it.status; }).join(', ')
      });
      return {
        action: 'REPAIRED_CLEARED',
        verifiedCheckpointIso: null,
        unresolvedCount: unresolvedAtCurrent.count,
        repaired: true,
        advanced: false
      };
    }
  }

  // 2. Advance verified checkpoint ONLY when ingestion is complete AND zero unresolved Gmail queue items exist
  if (!ingestionInProgress && ingestionCp) {
    var unresolvedAtIngestion = countUnresolvedGmailQueueItems(ss, ingestionCp);
    if (unresolvedAtIngestion.count === 0) {
      var didAdvance = advanceCheckpointIfVerified(
        ss,
        GMAIL_VERIFIED_CHECKPOINT_KEY,
        ingestionCp,
        true,
        config,
        'Verified full-window completion (' + runId + ', 0 unresolved Gmail items)'
      );
      return {
        action: didAdvance ? 'ADVANCED' : 'ALREADY_CURRENT',
        verifiedCheckpointIso: getStateValue(ss, GMAIL_VERIFIED_CHECKPOINT_KEY),
        unresolvedCount: 0,
        repaired: false,
        advanced: didAdvance
      };
    }
    return {
      action: 'HELD_UNRESOLVED_QUEUE',
      verifiedCheckpointIso: currentVerifiedCp,
      unresolvedCount: unresolvedAtIngestion.count,
      repaired: false,
      advanced: false
    };
  }

  return {
    action: 'HELD_INGESTION_INCOMPLETE',
    verifiedCheckpointIso: currentVerifiedCp,
    unresolvedCount: countUnresolvedGmailQueueItems(ss).count,
    repaired: false,
    advanced: false
  };
}

/**
 * Loads committed LIVE processed message IDs from the Processed tab for O(1) deduplication.
 * Dry-run runs never write here, so uncommitted messages are never skipped on live execution.
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @return {Object<string, Object>}
 */
function loadProcessedMessageMap(ss) {
  var sheet = ss.getSheetByName('Processed');
  var lastRow = sheet.getLastRow();
  var map = {};
  if (lastRow < 2) return map;
  var rows = sheet.getRange(2, 1, lastRow - 1, 9).getValues();
  for (var i = 0; i < rows.length; i++) {
    var msgId = String(rows[i][0] || '').trim();
    if (!msgId) continue;
    var status = String(rows[i][4] || '');
    if (status === 'VERIFIED_COMPLETE' || status === 'HANDLED' || status === 'NOISE_DROPPED' || status === 'INGESTED_QUEUED' || status === 'QUEUED') {
      map[msgId] = {
        row: i + 2,
        messageId: msgId,
        threadId: String(rows[i][1] || ''),
        status: status,
        outcome: String(rows[i][5] || '')
      };
    }
  }
  return map;
}

/**
 * Updates an existing Processed row's status (e.g., INGESTED_QUEUED -> VERIFIED_COMPLETE)
 * ONLY after tracker and Gmail changes have passed verification in LIVE mode.
 */
function markProcessedMessageVerified(ss, messageId, leadId, outcome, cfg) {
  var config = cfg || getConfig();
  if (config.DRY_RUN || !messageId) return false;
  var sheet = ss.getSheetByName('Processed');
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  var rows = sheet.getRange(2, 1, lastRow - 1, 9).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() === String(messageId).trim()) {
      rows[i][4] = 'VERIFIED_COMPLETE';
      if (outcome) rows[i][5] = String(outcome);
      if (leadId) rows[i][7] = String(leadId);
      rows[i][8] = new Date().toISOString();
      sheet.getRange(i + 2, 1, 1, 9).setValues([rows[i]]);
      return true;
    }
  }
  return false;
}

/**
 * Records a committed processed Gmail message ID in the Processed tab.
 * Refuses to write when DRY_RUN is true.
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {Object} entry
 * @param {Object=} cfg
 * @return {boolean} True if persisted, false if skipped due to DRY_RUN
 */
function recordProcessedMessage(ss, entry, cfg) {
  var config = cfg || getConfig();
  if (config.DRY_RUN) {
    return false;
  }
  var sheet = ss.getSheetByName('Processed');
  sheet.appendRow([
    String(entry.messageId || ''),
    String(entry.threadId || ''),
    String(entry.messageDateUtc || ''),
    String(entry.sourceTimezone || ''),
    String(entry.status || 'HANDLED'),
    String(entry.outcome || ''),
    String(entry.trackerKey || ''),
    String(entry.leadId || ''),
    new Date().toISOString()
  ]);
  return true;
}

/**
 * Enqueues a work item into Queue if its fingerprint is not already open/completed.
 * Redacts sensitive tokens before persistence.
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {Object} item
 * @return {{enqueued: boolean, queueId: string, reason: string}}
 */
function enqueuePendingItem(ss, item) {
  var sheet = ss.getSheetByName('Queue');
  var fingerprint = item.fingerprint || computeSha256Hex(
    [item.itemType, item.trackerKey, item.sourceId].join('|')
  );

  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    var existing = sheet.getRange(2, 1, lastRow - 1, 6).getValues();
    for (var i = 0; i < existing.length; i++) {
      var fp = String(existing[i][4] || '');
      var st = String(existing[i][5] || '');
      if (
        fp === fingerprint &&
        (st === 'PENDING' || st === 'IN_PROGRESS' || st === 'RETRY' || st === 'VERIFIED_DONE' || st === 'DONE')
      ) {
        return { enqueued: false, queueId: String(existing[i][0]), reason: 'DUPLICATE_FINGERPRINT' };
      }
    }
  }

  var nowIso = new Date().toISOString();
  var queueId = 'Q-' + nowIso.replace(/[-:TZ.]/g, '').slice(0, 14) + '-' + fingerprint.slice(0, 8);
  var safeContextStr = redactSensitiveTokens(JSON.stringify(item.sanitizedContext || {}));
  var safePatchStr = item.proposedPatch ? redactSensitiveTokens(JSON.stringify(item.proposedPatch)) : '';
  var safeEvidenceStr = item.evidence ? redactSensitiveTokens(JSON.stringify(item.evidence)) : '';

  sheet.appendRow([
    queueId,
    String(item.itemType || 'GMAIL_EVENT'),
    String(item.trackerKey || 'PRIMARY_BOARD'),
    String(item.sourceId || ''),
    fingerprint,
    'PENDING',
    0,
    '',
    '',
    '',
    safeContextStr,
    safePatchStr,
    safeEvidenceStr,
    item.validationStatus || 'UNVALIDATED',
    'PENDING',
    '',
    nowIso,
    nowIso
  ]);

  return { enqueued: true, queueId: queueId, reason: 'ENQUEUED' };
}

/**
 * Fetches up to batchSize actionable items (PENDING or due RETRY) from Queue.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {number} batchSize
 * @param {Date=} now
 * @return {Array<Object>}
 */
function getActionableQueueItems(ss, batchSize, now) {
  var sheet = ss.getSheetByName('Queue');
  var lastRow = sheet.getLastRow();
  if (lastRow < 2 || batchSize <= 0) return [];

  var nowMs = (now || new Date()).getTime();
  var rows = sheet.getRange(2, 1, lastRow - 1, 18).getValues();
  var items = [];

  for (var i = 0; i < rows.length && items.length < batchSize; i++) {
    var status = String(rows[i][5] || '');
    if (status !== 'PENDING' && status !== 'RETRY') continue;

    var nextRetryAt = rows[i][7] ? new Date(rows[i][7]).getTime() : 0;
    if (status === 'RETRY' && nextRetryAt > nowMs) continue;

    items.push(hydrateQueueRow_(i + 2, rows[i]));
  }

  return items;
}

/**
 * Finds a single Queue item by QueueId.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {string} queueId
 * @return {Object|null}
 */
function getQueueItemById(ss, queueId) {
  var sheet = ss.getSheetByName('Queue');
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  var rows = sheet.getRange(2, 1, lastRow - 1, 18).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === String(queueId)) {
      return hydrateQueueRow_(i + 2, rows[i]);
    }
  }
  return null;
}

function hydrateQueueRow_(rowNumber, r) {
  return {
    rowNumber: rowNumber,
    queueId: String(r[0]),
    itemType: String(r[1]),
    trackerKey: String(r[2]),
    sourceId: String(r[3]),
    fingerprint: String(r[4]),
    status: String(r[5]),
    attempts: Number(r[6] || 0),
    nextRetryAt: r[7] ? String(r[7]) : '',
    acknowledgedBy: String(r[8] || ''),
    acknowledgedAt: r[9] ? String(r[9]) : '',
    sanitizedContext: safeJsonParse_(r[10], {}),
    proposedPatch: safeJsonParse_(r[11], null),
    evidence: safeJsonParse_(r[12], null),
    validationStatus: String(r[13] || ''),
    verificationStatus: String(r[14] || ''),
    errorMessage: String(r[15] || ''),
    createdAt: String(r[16] || ''),
    updatedAt: String(r[17] || '')
  };
}

/**
 * Updates a Queue row's lifecycle status, acknowledgement, retry backoff, proposal, evidence, and verification.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {number} rowNumber 1-indexed row in Queue
 * @param {Object} update
 * @param {Object=} cfg
 */
function updateQueueItem(ss, rowNumber, update, cfg) {
  var config = cfg || getConfig();
  var sheet = ss.getSheetByName('Queue');
  var rowVals = sheet.getRange(rowNumber, 1, 1, 18).getValues()[0];

  var attempts = update.incrementAttempts ? Number(rowVals[6] || 0) + 1 : Number(rowVals[6] || 0);
  var status = update.status || String(rowVals[5]);
  var nextRetryAt = '';

  if (status === 'RETRY') {
    if (attempts >= config.QUEUE_MAX_ATTEMPTS) {
      status = 'DEAD_LETTER';
    } else {
      var delayMin = config.QUEUE_BASE_BACKOFF_MINUTES * Math.pow(2, Math.max(0, attempts - 1));
      nextRetryAt = new Date(Date.now() + delayMin * 60 * 1000).toISOString();
    }
  }

  rowVals[5] = status;
  rowVals[6] = attempts;
  rowVals[7] = nextRetryAt;
  if (update.acknowledgedBy !== undefined) rowVals[8] = String(update.acknowledgedBy || '');
  if (update.acknowledgedAt !== undefined) rowVals[9] = String(update.acknowledgedAt || '');
  if (update.proposedPatch !== undefined) {
    rowVals[11] = update.proposedPatch ? redactSensitiveTokens(JSON.stringify(update.proposedPatch)) : '';
  }
  if (update.evidence !== undefined) {
    rowVals[12] = update.evidence ? redactSensitiveTokens(JSON.stringify(update.evidence)) : '';
  }
  if (update.validationStatus !== undefined) rowVals[13] = String(update.validationStatus);
  if (update.verificationStatus !== undefined) rowVals[14] = String(update.verificationStatus);
  if (update.errorMessage !== undefined) rowVals[15] = redactSensitiveTokens(String(update.errorMessage || ''));
  rowVals[17] = new Date().toISOString();

  sheet.getRange(rowNumber, 1, 1, 18).setValues([rowVals]);
}

/**
 * Antigravity handoff step 1: Export actionable Queue items with minimal redacted context.
 * @param {Object=} options { batchSize, cfg, stateSs, now }
 * @return {{count: number, mode: string, reportingTimezone: string, items: Array<Object>}}
 */
function exportPendingQueueForAntigravity(options) {
  var opts = options || {};
  var cfg = opts.cfg || getConfig();
  var stateSs = opts.stateSs || openStateSpreadsheet(cfg);
  ensureStateSchema_(stateSs, cfg);
  var items = getActionableQueueItems(stateSs, opts.batchSize || cfg.QUEUE_BATCH_SIZE, opts.now);
  return {
    count: items.length,
    mode: cfg.DRY_RUN ? 'DRY_RUN' : 'LIVE',
    reportingTimezone: cfg.REPORTING_TIMEZONE,
    items: items
  };
}

/**
 * Antigravity handoff step 2: Acknowledge (claim) a Queue item before submitting a proposal.
 * Prevents duplicate concurrent analysis.
 *
 * @param {string} queueId
 * @param {string} actor e.g. 'antigravity-session'
 * @param {Object=} options { cfg, stateSs }
 * @return {{ok: boolean, status: string, reason: string}}
 */
function acknowledgeQueueItem(queueId, actor, options) {
  var opts = options || {};
  var cfg = opts.cfg || getConfig();
  var stateSs = opts.stateSs || openStateSpreadsheet(cfg);
  ensureStateSchema_(stateSs, cfg);

  var item = getQueueItemById(stateSs, queueId);
  if (!item) {
    return { ok: false, status: 'NOT_FOUND', reason: 'Queue item not found: ' + queueId };
  }
  if (item.status !== 'PENDING' && item.status !== 'RETRY') {
    return { ok: false, status: item.status, reason: 'Queue item is not claimable in status: ' + item.status };
  }

  updateQueueItem(stateSs, item.rowNumber, {
    status: 'IN_PROGRESS',
    acknowledgedBy: actor || 'antigravity',
    acknowledgedAt: new Date().toISOString()
  }, cfg);

  return { ok: true, status: 'IN_PROGRESS', reason: 'Acknowledged' };
}

/**
 * Antigravity handoff step 3: Submit a structured proposal with verified evidence.
 * Runs deterministic validation, applies (LIVE) or logs (DRY_RUN), verifies post-write,
 * and marks VERIFIED_DONE only after verification passes.
 *
 * @param {string} queueId
 * @param {Object} proposal { action, leadId, patch, evidence, proposedLabels, reasoning, actor }
 * @param {Object=} options { runId, cfg, stateSs }
 * @return {Object}
 */
function submitAntigravityProposal(queueId, proposal, options) {
  var opts = options || {};
  var cfg = opts.cfg || getConfig();
  var stateSs = opts.stateSs || openStateSpreadsheet(cfg);
  ensureStateSchema_(stateSs, cfg);
  var runId = opts.runId || ('AGY-HANDOFF-' + Date.now());

  var item = getQueueItemById(stateSs, queueId);
  if (!item) {
    return { ok: false, reason: 'Queue item not found: ' + queueId };
  }
  if (!proposal || !proposal.action) {
    return { ok: false, reason: 'Proposal missing required action' };
  }

  // Require structured evidence for any state-changing proposal
  var evidence = proposal.evidence || null;
  if (
    (proposal.action === 'PROPOSE_UPDATE' || proposal.action === 'LABEL_ONLY') &&
    (!evidence || !evidence.sourceId || !evidence.evidenceSummary)
  ) {
    updateQueueItem(stateSs, item.rowNumber, {
      status: 'RETRY',
      incrementAttempts: true,
      validationStatus: 'MISSING_EVIDENCE',
      verificationStatus: 'SKIPPED',
      errorMessage: 'Proposal requires evidence.sourceId and evidence.evidenceSummary'
    }, cfg);
    return { ok: false, validationStatus: 'MISSING_EVIDENCE', reason: 'Missing required evidence fields' };
  }

  if (proposal.action === 'IGNORE') {
    updateQueueItem(stateSs, item.rowNumber, {
      status: cfg.DRY_RUN ? 'DRY_RUN_LOGGED' : 'VERIFIED_DONE',
      acknowledgedBy: proposal.actor || item.acknowledgedBy || 'antigravity',
      evidence: evidence,
      validationStatus: 'VERIFIED_NO_CHANGE',
      verificationStatus: 'VERIFIED_NO_WRITE',
      errorMessage: proposal.reasoning || ''
    }, cfg);
    if (!cfg.DRY_RUN && item.sourceId) {
      markProcessedMessageVerified(stateSs, item.sourceId, proposal.leadId || '', 'HANDOFF_VERIFIED_NO_WRITE', cfg);
    }
    appendAuditLog(stateSs, {
      runId: runId,
      pipeline: 'ANTIGRAVITY_HANDOFF',
      mode: cfg.DRY_RUN ? 'DRY_RUN' : 'LIVE',
      trackerKey: item.trackerKey,
      leadId: proposal.leadId || '',
      sourceId: item.sourceId,
      action: 'HANDOFF_VERIFIED_NO_CHANGE',
      validationStatus: 'PASSED',
      verificationStatus: 'VERIFIED_NO_WRITE',
      details: proposal.reasoning || (evidence ? evidence.evidenceSummary : '')
    });
    return { ok: true, action: 'IGNORE', verified: true };
  }

  if (proposal.action === 'NEEDS_HUMAN_REVIEW') {
    updateQueueItem(stateSs, item.rowNumber, {
      status: 'NEEDS_REVIEW',
      acknowledgedBy: proposal.actor || item.acknowledgedBy || 'antigravity',
      evidence: evidence,
      validationStatus: 'HUMAN_REVIEW_REQUIRED',
      verificationStatus: 'SKIPPED',
      errorMessage: proposal.reasoning || 'Flagged for human review'
    }, cfg);
    return { ok: true, action: 'NEEDS_HUMAN_REVIEW', verified: false };
  }

  if (proposal.action === 'PROPOSE_UPDATE') {
    if (!proposal.leadId || !proposal.patch) {
      updateQueueItem(stateSs, item.rowNumber, {
        status: 'RETRY',
        incrementAttempts: true,
        validationStatus: 'MALFORMED_PROPOSAL',
        verificationStatus: 'SKIPPED',
        errorMessage: 'PROPOSE_UPDATE requires leadId and patch'
      }, cfg);
      return { ok: false, validationStatus: 'MALFORMED_PROPOSAL', reason: 'Missing leadId or patch' };
    }

    var expectedHash = null;
    var cands = (item.sanitizedContext && item.sanitizedContext.candidateLeads) || [];
    for (var i = 0; i < cands.length; i++) {
      if (cands[i].leadId === proposal.leadId) {
        expectedHash = cands[i].rowHash || null;
        break;
      }
    }

    var applyRes = applyOrLogTrackerPatch({
      runId: runId,
      trackerKey: item.trackerKey,
      leadId: proposal.leadId,
      sourceId: item.sourceId,
      expectedRowHash: expectedHash,
      patch: proposal.patch,
      stateSs: stateSs,
      cfg: cfg
    });

    if (applyRes.ok) {
      updateQueueItem(stateSs, item.rowNumber, {
        status: cfg.DRY_RUN ? 'DRY_RUN_LOGGED' : 'VERIFIED_DONE',
        acknowledgedBy: proposal.actor || item.acknowledgedBy || 'antigravity',
        proposedPatch: proposal.patch,
        evidence: evidence,
        validationStatus: applyRes.validationStatus,
        verificationStatus: cfg.DRY_RUN ? 'DRY_RUN_NO_WRITE' : 'VERIFIED',
        errorMessage: ''
      }, cfg);
      if (!cfg.DRY_RUN && item.sourceId) {
        markProcessedMessageVerified(stateSs, item.sourceId, proposal.leadId, 'HANDOFF_VERIFIED:' + applyRes.action, cfg);
      }
      return {
        ok: true,
        action: applyRes.action,
        applied: applyRes.applied,
        verified: applyRes.verified,
        validationStatus: applyRes.validationStatus
      };
    }

    var nextStatus = applyRes.validationStatus === 'CONFLICT' ? 'CONFLICT' : 'RETRY';
    updateQueueItem(stateSs, item.rowNumber, {
      status: nextStatus,
      incrementAttempts: true,
      acknowledgedBy: proposal.actor || item.acknowledgedBy || 'antigravity',
      proposedPatch: proposal.patch,
      evidence: evidence,
      validationStatus: applyRes.validationStatus || 'FAILED',
      verificationStatus: 'FAILED',
      errorMessage: applyRes.reason
    }, cfg);
    return {
      ok: false,
      action: applyRes.action,
      validationStatus: applyRes.validationStatus,
      reason: applyRes.reason
    };
  }

  return { ok: false, reason: 'Unsupported proposal action: ' + proposal.action };
}

/**
 * Private Sheets-based Antigravity handoff consumer:
 * Scans Queue for rows written by Antigravity with Status = 'PROPOSAL_SUBMITTED',
 * validates each proposal deterministically through submitAntigravityProposal(),
 * applies + verifies (LIVE) or logs (DRY_RUN), and upgrades Processed -> VERIFIED_COMPLETE.
 * No public unauthenticated webhook required; uses private Google Sheets access only.
 *
 * @param {Object=} options { runId, cfg, stateSs }
 * @return {Object} Summary of processed proposals
 */
function processSubmittedAntigravityProposals(options) {
  var opts = options || {};
  var cfg = opts.cfg || getConfig();
  var stateSs = opts.stateSs || openStateSpreadsheet(cfg);
  ensureStateSchema_(stateSs, cfg);
  var runId = opts.runId || ('AGY-SHEET-' + Date.now());
  var sheet = stateSs.getSheetByName('Queue');
  var lastRow = sheet.getLastRow();

  var summary = {
    processed: 0,
    verified: 0,
    rejectedOrRetried: 0,
    writesProposed: 0,
    writesApplied: 0,
    writesVerified: 0,
    results: []
  };
  if (lastRow < 2) return summary;

  var rows = sheet.getRange(2, 1, lastRow - 1, 18).getValues();
  for (var i = 0; i < rows.length; i++) {
    var status = String(rows[i][5] || '').trim();
    if (status !== 'PROPOSAL_SUBMITTED') continue;

    var queueId = String(rows[i][0] || '').trim();
    var actor = String(rows[i][8] || 'antigravity-cloud').trim();
    var rawProposal = safeJsonParse_(rows[i][11], null);
    var rawEvidence = safeJsonParse_(rows[i][12], null);

    var proposal = rawProposal && typeof rawProposal === 'object' ? rawProposal : {};
    if (!proposal.actor) proposal.actor = actor;
    if (!proposal.evidence && rawEvidence) proposal.evidence = rawEvidence;

    var res = submitAntigravityProposal(queueId, proposal, {
      runId: runId,
      cfg: cfg,
      stateSs: stateSs
    });

    summary.processed++;
    if (proposal.action === 'PROPOSE_UPDATE') summary.writesProposed++;
    if (res.applied) summary.writesApplied++;
    if (res.verified) {
      summary.writesVerified++;
      summary.verified++;
    } else if (!res.ok) {
      summary.rejectedOrRetried++;
    }
    summary.results.push({ queueId: queueId, action: proposal.action || '', ok: res.ok, verified: Boolean(res.verified), reason: res.reason || '' });
  }

  return summary;
}

/**
 * Appends an AUDIT_EVENT record to RunLog (redacted, literal-safe).
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {Object} entry
 */
function appendAuditLog(ss, entry) {
  var sheet = ss.getSheetByName('RunLog');
  sheet.appendRow([
    new Date().toISOString(),
    String(entry.runId || ''),
    'AUDIT_EVENT',
    String(entry.pipeline || ''),
    String(entry.mode || 'DRY_RUN'),
    String(entry.trackerKey || ''),
    String(entry.leadId || ''),
    String(entry.sourceId || ''),
    String(entry.action || ''),
    String(entry.validationStatus || ''),
    String(entry.verificationStatus || ''),
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    entry.isError ? 1 : 0,
    0,
    redactSensitiveTokens(String(entry.patchSummary || '') + (entry.details ? ' | ' + String(entry.details) : ''))
  ]);
}

/**
 * Appends a RUN_SUMMARY metrics record to RunLog.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss
 * @param {Object} metrics
 */
function appendUsageMetrics(ss, metrics) {
  var sheet = ss.getSheetByName('RunLog');
  sheet.appendRow([
    new Date().toISOString(),
    String(metrics.runId || ''),
    'RUN_SUMMARY',
    String(metrics.pipeline || ''),
    String(metrics.mode || 'DRY_RUN'),
    String(metrics.trackerKey || ''),
    '',
    '',
    String(metrics.checkpointAdvanced ? 'CHECKPOINT_ADVANCED' : (metrics.skippedReason || 'COMPLETED')),
    '',
    metrics.checkpointAdvanced ? 'VERIFIED' : 'HELD',
    Number(metrics.gmailMessagesExamined || 0),
    Number(metrics.duplicatesSkipped || 0),
    Number(metrics.noiseDropped || 0),
    Number(metrics.queueEnqueued || 0),
    Number(metrics.queueProcessed || 0),
    Number(metrics.vacancyFetches || 0),
    Number(metrics.vacancyCacheHits || 0),
    Number(metrics.aiRequests || 0),
    Number(metrics.aiInputTokens || 0),
    Number(metrics.aiOutputTokens || 0),
    Number(metrics.writesProposed || 0),
    Number(metrics.writesApplied || 0),
    Number(metrics.writesVerified || 0),
    Number(metrics.errors || 0),
    Number(metrics.durationMs || 0),
    redactSensitiveTokens(String(metrics.details || ''))
  ]);
}

/**
 * Safe JSON parser helper.
 * @param {*} raw
 * @param {*} fallback
 * @return {*}
 */
function safeJsonParse_(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}
