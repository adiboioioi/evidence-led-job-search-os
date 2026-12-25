/**
 * Gmail.gs — Incremental Gmail ingestion via Advanced Gmail API v1 (gmail.readonly compatible),
 * pagination-safe cursor management, dry-run isolation, sent follow-up & job-alert handling,
 * sensitive-token redaction, deterministic pre-matching, and approval-gated Careers label updates.
 *
 * Reconciled with recruitment-tracker/SKILL.md:
 * - Uses Gmail.Users.Messages.list / Messages.get (metadata first, full only when kept) / Labels.list.
 * - Separates GMAIL_INGESTION_STATE_JSON (pagination cursor) from GMAIL_VERIFIED_CHECKPOINT_ISO.
 * - Uses run-start UTC timestamp as the upper boundary, never completion time.
 * - DRY_RUN never writes to Processed, Queue, Config checkpoints, production trackers, or Gmail.
 * - Retains original source timezone alongside Europe/London reporting time.
 * - Reviews sent follow-ups and preserves recruitment job alerts (never discards alerts as noise).
 * - Careers label updates are strictly blocked unless DRY_RUN=false AND ALLOW_GMAIL_LABEL_WRITES=true.
 */

var GMAIL_VERIFIED_CHECKPOINT_KEY = 'GMAIL_VERIFIED_CHECKPOINT_ISO';
var GMAIL_INGESTION_CHECKPOINT_KEY = 'GMAIL_INGESTION_CHECKPOINT_ISO';
var GMAIL_INGESTION_STATE_KEY = 'GMAIL_INGESTION_STATE_JSON';

/**
 * Builds incremental Gmail search query using verified checkpoint minus 7-day overlap.
 * Discloses first-run fallback when checkpoint is missing or invalid.
 *
 * @param {string|null} checkpointIso
 * @param {Object} cfg
 * @param {Date=} runStartDate
 * @return {{query: string, windowStartIso: string, runStartIso: string, firstRunFallback: boolean}}
 */
function buildIncrementalGmailQuery(checkpointIso, cfg, runStartDate) {
  var refStart = runStartDate instanceof Date ? runStartDate : new Date();
  var runStartIso = refStart.toISOString();
  var firstRunFallback = false;
  var windowStart;

  if (checkpointIso && !isNaN(new Date(checkpointIso).getTime()) && new Date(checkpointIso).getTime() <= refStart.getTime()) {
    var cpDate = new Date(checkpointIso);
    windowStart = new Date(cpDate.getTime() - cfg.GMAIL_OVERLAP_DAYS * 24 * 60 * 60 * 1000);
  } else {
    firstRunFallback = true;
    windowStart = new Date(refStart.getTime() - cfg.GMAIL_INITIAL_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  }

  var afterDate = formatGmailSearchDate(windowStart);
  var terms = cfg.GMAIL_QUERY_TERMS.join(' OR ');
  // Includes received mail and sent follow-ups; excludes trash, spam, drafts.
  var query = 'after:' + afterDate + ' -in:trash -in:spam -in:drafts (' + terms + ')';

  return {
    query: query,
    windowStartIso: windowStart.toISOString(),
    runStartIso: runStartIso,
    firstRunFallback: firstRunFallback
  };
}

/**
 * Stage 1: Deterministic metadata filter (runs on format='metadata' BEFORE fetching body).
 * Preserves sent follow-ups and recruitment job alerts; drops only confirmed non-recruitment noise.
 *
 * @param {{from: string, to: string, subject: string, labelIds: Array<string>}} meta
 * @param {Object} cfg
 * @return {{keep: boolean, category: string, reason: string, signalScore: number}}
 */
function filterMessageMetadata(meta, cfg) {
  var from = String(meta.from || '');
  var to = String(meta.to || '');
  var subject = String(meta.subject || '');
  var labelIds = meta.labelIds || [];
  var isSent = labelIds.indexOf('SENT') !== -1;

  // 1. Check recruitment job alerts FIRST so they are never discarded as generic noise
  for (var ja = 0; ja < cfg.JOB_ALERT_SENDER_PATTERNS.length; ja++) {
    if (cfg.JOB_ALERT_SENDER_PATTERNS[ja].test(from)) {
      return { keep: true, category: 'JOB_ALERT', reason: 'JOB_ALERT_SENDER', signalScore: 2 };
    }
  }
  for (var js = 0; js < cfg.JOB_ALERT_SUBJECT_PATTERNS.length; js++) {
    if (cfg.JOB_ALERT_SUBJECT_PATTERNS[js].test(subject)) {
      return { keep: true, category: 'JOB_ALERT', reason: 'JOB_ALERT_SUBJECT', signalScore: 2 };
    }
  }

  // 2. Drop confirmed non-recruitment noise before reading body
  for (var i = 0; i < cfg.NOISE_SENDER_PATTERNS.length; i++) {
    if (cfg.NOISE_SENDER_PATTERNS[i].test(from)) {
      return { keep: false, category: 'NOISE', reason: 'NOISE_SENDER', signalScore: 0 };
    }
  }
  for (var j = 0; j < cfg.NOISE_SUBJECT_PATTERNS.length; j++) {
    if (cfg.NOISE_SUBJECT_PATTERNS[j].test(subject)) {
      return { keep: false, category: 'NOISE', reason: 'NOISE_SUBJECT', signalScore: 0 };
    }
  }

  // 3. Sent follow-ups: check recipient or subject for recruitment signals
  if (isSent) {
    var sentHaystack = to + ' ' + subject;
    for (var sr = 0; sr < cfg.RECRUITMENT_SENDER_PATTERNS.length; sr++) {
      if (cfg.RECRUITMENT_SENDER_PATTERNS[sr].test(sentHaystack)) {
        return { keep: true, category: 'SENT_FOLLOW_UP', reason: 'SENT_RECRUITMENT_RECIPIENT', signalScore: 2 };
      }
    }
    for (var ss = 0; ss < cfg.RECRUITMENT_SUBJECT_PATTERNS.length; ss++) {
      if (cfg.RECRUITMENT_SUBJECT_PATTERNS[ss].test(subject)) {
        return { keep: true, category: 'SENT_FOLLOW_UP', reason: 'SENT_RECRUITMENT_SUBJECT', signalScore: 2 };
      }
    }
    return { keep: false, category: 'NOISE', reason: 'UNRELATED_SENT_MAIL', signalScore: 0 };
  }

  // 4. Received recruitment correspondence
  var score = 0;
  for (var s = 0; s < cfg.RECRUITMENT_SENDER_PATTERNS.length; s++) {
    if (cfg.RECRUITMENT_SENDER_PATTERNS[s].test(from)) {
      score += 2;
      break;
    }
  }
  for (var k = 0; k < cfg.RECRUITMENT_SUBJECT_PATTERNS.length; k++) {
    if (cfg.RECRUITMENT_SUBJECT_PATTERNS[k].test(subject)) {
      score += 2;
      break;
    }
  }

  if (score === 0) {
    return { keep: false, category: 'NOISE', reason: 'NO_RECRUITMENT_SIGNAL', signalScore: 0 };
  }
  return { keep: true, category: 'RECRUITMENT', reason: 'RECRUITMENT_SIGNAL', signalScore: score };
}

/**
 * Extracts a header value case-insensitively from Gmail API message.payload.headers.
 * @param {Array<Object>} headers
 * @param {string} name
 * @return {string}
 */
function getGmailHeader_(headers, name) {
  if (!headers || !headers.length) return '';
  var target = name.toLowerCase();
  for (var i = 0; i < headers.length; i++) {
    if (String(headers[i].name || '').toLowerCase() === target) {
      return String(headers[i].value || '');
    }
  }
  return '';
}

/**
 * Extracts plain-text body from an Advanced Gmail API full message payload.
 * Never persists raw payloads.
 *
 * @param {Object} payload
 * @return {string}
 */
function extractPlainBodyFromPayload_(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body && payload.body.data) {
    return decodeBase64Url_(payload.body.data);
  }
  if (payload.parts && payload.parts.length) {
    // Prefer text/plain part first
    for (var i = 0; i < payload.parts.length; i++) {
      var plain = extractPlainBodyFromPayload_(payload.parts[i]);
      if (plain) return plain;
    }
  }
  if (payload.mimeType === 'text/html' && payload.body && payload.body.data) {
    return decodeBase64Url_(payload.body.data)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ');
  }
  if (payload.body && payload.body.data) {
    return decodeBase64Url_(payload.body.data);
  }
  return '';
}

function decodeBase64Url_(data) {
  if (!data) return '';
  // Apps Script Advanced Gmail Service v1 returns payload.body.data as a byte array (number[])
  if (Array.isArray(data)) {
    try {
      return Utilities.newBlob(data).getDataAsString('UTF-8');
    } catch (e) {
      return '';
    }
  }
  try {
    var cleaned = String(data).replace(/\s+/g, '');
    if (typeof Utilities.base64DecodeWebSafe === 'function') {
      var wsBytes = Utilities.base64DecodeWebSafe(cleaned);
      return Utilities.newBlob(wsBytes).getDataAsString('UTF-8');
    }
    var normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
    while (normalized.length % 4 !== 0) normalized += '=';
    var bytes = Utilities.base64Decode(normalized);
    return Utilities.newBlob(bytes).getDataAsString('UTF-8');
  } catch (e) {
    return '';
  }
}

/**
 * Extracts a minimal, token-redacted plain-text excerpt. Never persists full bodies.
 * @param {string} plainBody
 * @param {number} maxChars
 * @return {string}
 */
function buildSanitizedSnippet(plainBody, maxChars) {
  var text = String(plainBody || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  var quoteIdx = text.search(/\nOn .+wrote:\n|\nFrom:\s.+\nSent:\s|\nFrom:\s.+[\r\n]+Sent:\s/i);
  if (quoteIdx > 60) {
    text = text.slice(0, quoteIdx).trim();
  }

  var redacted = redactSensitiveTokens(text);
  if (redacted.length > maxChars) {
    return redacted.slice(0, maxChars) + '...';
  }
  return redacted;
}

/**
 * Deterministic event classifier supporting received mail, sent follow-ups, and job alerts.
 *
 * @param {{subject: string, from: string, snippet: string, category: string, isSent: boolean}} msg
 * @return {{eventType: string, proposedStatus: string|null, confidence: string, careersSublabels: Array<string>}}
 */
function classifyEmailDeterministic(msg) {
  var cfg = DEFAULT_CONFIG;
  if (msg.category === 'JOB_ALERT') {
    return {
      eventType: 'JOB_ALERT',
      proposedStatus: null, // Never create a Board application from a job alert
      confidence: 'HIGH',
      careersSublabels: [cfg.CAREERS_LABELS.JOB_ALERTS]
    };
  }

  if (msg.isSent || msg.category === 'SENT_FOLLOW_UP') {
    return {
      eventType: 'SENT_FOLLOW_UP',
      proposedStatus: null, // Distinguish sent follow-up from recruiter reply; never alter status blindly
      confidence: 'HIGH',
      careersSublabels: [cfg.CAREERS_LABELS.APPLICATIONS_AND_UPDATES]
    };
  }

  var combined = (msg.subject || '') + '\n' + (msg.snippet || '');

  if (/application\s+withdrawn|withdrawn\s+because/i.test(combined)) {
    return {
      eventType: 'WITHDRAWN',
      proposedStatus: 'Withdrawn',
      confidence: 'HIGH',
      careersSublabels: [cfg.CAREERS_LABELS.OUTCOMES]
    };
  }
  // Require explicit employer decision phrasing in fresh (non-quoted) text for REJECTION
  if (/we\s+regret\s+to\s+inform|not\s+eligible\s+for\s+this\s+programme|will\s+not\s+be\s+progressing|not\s+moving\s+forward\s+with\s+your\s+application|unable\s+to\s+progress\s+your\s+application|decided\s+not\s+to\s+proceed/i.test(combined)) {
    return {
      eventType: 'REJECTION',
      proposedStatus: 'Rejected',
      confidence: 'HIGH',
      careersSublabels: [cfg.CAREERS_LABELS.OUTCOMES]
    };
  }
  if (/unfortunately|not\s+moving\s+forward|unsuccessful/i.test(combined)) {
    return {
      eventType: 'POSSIBLE_REJECTION',
      proposedStatus: null, // Insufficient explicit decision evidence; queue for Antigravity review
      confidence: 'LOW',
      careersSublabels: [cfg.CAREERS_LABELS.OUTCOMES]
    };
  }
  if (/offer\s+of\s+employment|pleased\s+to\s+offer\s+you/i.test(combined)) {
    return {
      eventType: 'OFFER',
      proposedStatus: 'Offer',
      confidence: 'HIGH',
      careersSublabels: [cfg.CAREERS_LABELS.OUTCOMES, cfg.CAREERS_LABELS.ACTION_REQUIRED]
    };
  }
  if (/vacancy\s+closed|position\s+(?:is\s+)?closed|no\s+longer\s+accepting\s+applications/i.test(combined)) {
    return {
      eventType: 'CLOSED_POSTING',
      proposedStatus: null, // Do not infer personal rejection from a closed posting
      confidence: 'MEDIUM',
      careersSublabels: [cfg.CAREERS_LABELS.CLOSED_POSTINGS]
    };
  }
  if (/interview\s+(invitation|scheduled|confirmation)|invite\s+you\s+to\s+(?:an?\s+)?interview/i.test(combined)) {
    return {
      eventType: 'INTERVIEW',
      proposedStatus: 'Interview / active lead',
      confidence: 'HIGH',
      careersSublabels: [cfg.CAREERS_LABELS.ASSESSMENTS_AND_INTERVIEWS, cfg.CAREERS_LABELS.ACTION_REQUIRED]
    };
  }
  if (/online\s+assessment|job\s+insight\s+assessment|coding\s+assessment|hirevue/i.test(combined)) {
    return {
      eventType: 'ASSESSMENT',
      proposedStatus: 'Interview / active lead',
      confidence: 'MEDIUM',
      careersSublabels: [cfg.CAREERS_LABELS.ASSESSMENTS_AND_INTERVIEWS, cfg.CAREERS_LABELS.ACTION_REQUIRED]
    };
  }
  if (/thank\s+you\s+for\s+applying|application\s+(?:received|submitted|confirmation)/i.test(combined)) {
    return {
      eventType: 'APPLICATION_RECEIPT',
      proposedStatus: 'Applied',
      confidence: 'HIGH',
      careersSublabels: [cfg.CAREERS_LABELS.APPLICATIONS_AND_UPDATES]
    };
  }

  return {
    eventType: 'UNKNOWN',
    proposedStatus: null,
    confidence: 'LOW',
    careersSublabels: [cfg.CAREERS_LABELS.APPLICATIONS_AND_UPDATES]
  };
}

/**
 * Deterministically matches an email against candidate tracker rows.
 * Strict ambiguity guardrail: never auto-assigns when employer has multiple rows without
 * unique role, requisition, or thread evidence.
 *
 * @param {{from: string, to: string, subject: string, snippet: string, threadId: string}} msg
 * @param {Array<Object>} trackerRows
 * @return {{matchType: string, row: Object|null, candidates: Array<Object>, reason: string}}
 */
function matchEmailToTrackerRow(msg, trackerRows) {
  var haystack = ((msg.from || '') + ' ' + (msg.to || '') + ' ' + (msg.subject || '') + ' ' + (msg.snippet || '')).toLowerCase();
  var threadId = String(msg.threadId || '');

  if (threadId || msg.messageId) {
    for (var i = 0; i < trackerRows.length; i++) {
      var receipt = String(trackerRows[i].receiptContact || '');
      var links = (trackerRows[i].receiptLinks || []).join(' ');
      var evidenceBlob = receipt + ' ' + links;
      if ((threadId && evidenceBlob.indexOf(threadId) !== -1) || (msg.messageId && evidenceBlob.indexOf(msg.messageId) !== -1)) {
        return {
          matchType: 'EXACT_THREAD',
          row: trackerRows[i],
          candidates: [trackerRows[i]],
          reason: 'Matched existing Gmail message/thread link'
        };
      }
    }
  }

  var employerMatches = [];
  for (var j = 0; j < trackerRows.length; j++) {
    var emp = String(trackerRows[j].employer || '').trim();
    if (emp.length < 3) continue;
    if (haystack.indexOf(emp.toLowerCase()) !== -1) {
      employerMatches.push(trackerRows[j]);
    }
  }

  if (employerMatches.length === 0) {
    return { matchType: 'UNMATCHED', row: null, candidates: [], reason: 'No existing employer row matched' };
  }
  if (employerMatches.length === 1) {
    return { matchType: 'UNIQUE_EMPLOYER', row: employerMatches[0], candidates: employerMatches, reason: 'Unique employer row matched' };
  }

  var roleMatches = [];
  for (var k = 0; k < employerMatches.length; k++) {
    var row = employerMatches[k];
    var roleTokens = extractSignificantTokens_(row.role || '');
    var hits = 0;
    for (var t = 0; t < roleTokens.length; t++) {
      if (haystack.indexOf(roleTokens[t]) !== -1) hits++;
    }
    var marketNorm = String(row.market || '').toLowerCase();
    var marketHit = marketNorm && marketNorm !== 'unconfirmed' && haystack.indexOf(marketNorm) !== -1;

    if (hits >= 2 || (hits >= 1 && marketHit)) {
      roleMatches.push(row);
    }
  }

  if (roleMatches.length === 1) {
    return {
      matchType: 'DISAMBIGUATED_ROLE',
      row: roleMatches[0],
      candidates: employerMatches,
      reason: 'Disambiguated among multiple employer rows by role/market evidence'
    };
  }

  return {
    matchType: 'AMBIGUOUS',
    row: null,
    candidates: employerMatches.slice(0, 5),
    reason: 'Multiple rows for employer (' + employerMatches.length + ') without unique role/location/requisition evidence'
  };
}

function extractSignificantTokens_(text) {
  var stop = {
    summer: true, internship: true, intern: true, programme: true, program: true,
    junior: true, graduate: true, role: true, 2026: true, 2027: true, with: true, from: true, team: true
  };
  var parts = String(text || '').toLowerCase().split(/[^a-z0-9]+/);
  var tokens = [];
  for (var i = 0; i < parts.length; i++) {
    if (parts[i].length >= 4 && !stop[parts[i]]) tokens.push(parts[i]);
  }
  return tokens;
}

/* ==================== APPROVAL-GATED CAREERS LABEL MECHANISM ==================== */

/**
 * Resolves existing Gmail Careers label names to IDs using gmail.readonly-compatible Labels.list.
 * NEVER creates labels; explicitly reports any missing expected labels.
 *
 * @param {Object=} cfg
 * @return {{byName: Object<string, string>, missing: Array<string>}}
 */
function resolveCareersLabels(cfg) {
  var config = cfg || getConfig();
  var res = Gmail.Users.Labels.list('me');
  var labels = (res && res.labels) || [];
  var existingByLower = {};
  for (var i = 0; i < labels.length; i++) {
    existingByLower[String(labels[i].name || '').toLowerCase()] = {
      id: String(labels[i].id),
      name: String(labels[i].name)
    };
  }

  var byName = {};
  var missing = [];
  var expectedKeys = Object.keys(config.CAREERS_LABELS);
  for (var j = 0; j < expectedKeys.length; j++) {
    var expectedName = config.CAREERS_LABELS[expectedKeys[j]];
    var found = existingByLower[expectedName.toLowerCase()];
    if (found) {
      byName[expectedName] = found.id;
    } else {
      missing.push(expectedName);
    }
  }

  return { byName: byName, missing: missing };
}

/**
 * Computes the minimal Careers label modification plan for a message.
 * Preserves unrelated labels, read/unread state, stars, and inbox placement.
 * Removes Careers/Action required ONLY when verifiedActionResolved === true.
 *
 * @param {{messageId: string, labelIds: Array<string>}} msg
 * @param {{careersSublabels: Array<string>}} classification
 * @param {{byName: Object<string, string>, missing: Array<string>}} labelResolution
 * @param {Object=} options { verifiedActionResolved: boolean, cfg }
 * @return {{messageId: string, addLabelIds: Array<string>, removeLabelIds: Array<string>, missingLabels: Array<string>, noOp: boolean}}
 */
function planCareersLabelUpdate(msg, classification, labelResolution, options) {
  var opts = options || {};
  var cfg = opts.cfg || getConfig();
  var current = msg.labelIds || [];
  var desiredNames = [cfg.CAREERS_LABELS.ROOT].concat((classification && classification.careersSublabels) || []);
  var addLabelIds = [];
  var removeLabelIds = [];
  var missingLabels = [];

  for (var i = 0; i < desiredNames.length; i++) {
    var name = desiredNames[i];
    var id = labelResolution.byName[name];
    if (!id) {
      missingLabels.push(name);
      continue;
    }
    if (current.indexOf(id) === -1 && addLabelIds.indexOf(id) === -1) {
      addLabelIds.push(id);
    }
  }

  var actionReqId = labelResolution.byName[cfg.CAREERS_LABELS.ACTION_REQUIRED];
  if (opts.verifiedActionResolved === true && actionReqId && current.indexOf(actionReqId) !== -1) {
    removeLabelIds.push(actionReqId);
  }

  return {
    messageId: msg.messageId,
    addLabelIds: addLabelIds,
    removeLabelIds: removeLabelIds,
    missingLabels: missingLabels,
    noOp: addLabelIds.length === 0 && removeLabelIds.length === 0
  };
}

/**
 * Applies an approval-gated Careers label update and verifies post-modify state.
 * Strictly blocked unless DRY_RUN=false AND ALLOW_GMAIL_LABEL_WRITES=true.
 *
 * @param {string} messageId
 * @param {Object} plan Output of planCareersLabelUpdate()
 * @param {Object=} options { runId, cfg, stateSs, priorLabelIds }
 * @return {{ok: boolean, applied: boolean, verified: boolean, action: string, reason: string}}
 */
function applyCareersLabelUpdate(messageId, plan, options) {
  var opts = options || {};
  var cfg = opts.cfg || getConfig();
  var stateSs = opts.stateSs || openStateSpreadsheet(cfg);
  var runId = opts.runId || ('LBL-' + Date.now());

  if (!plan || plan.noOp) {
    return { ok: true, applied: false, verified: true, action: 'LABEL_NO_OP', reason: 'Already labelled' };
  }

  if (cfg.DRY_RUN || !cfg.ALLOW_GMAIL_LABEL_WRITES) {
    appendAuditLog(stateSs, {
      runId: runId,
      pipeline: 'GMAIL_LABELS',
      mode: cfg.DRY_RUN ? 'DRY_RUN' : 'READ_ONLY_GATE',
      sourceId: messageId,
      action: 'LABEL_UPDATE_PROPOSED_ONLY',
      validationStatus: 'GATED',
      verificationStatus: 'NO_WRITE',
      patchSummary: JSON.stringify({ add: plan.addLabelIds, remove: plan.removeLabelIds }),
      details: 'Blocked until DRY_RUN=false, ALLOW_GMAIL_LABEL_WRITES=true, and gmail.modify scope approved'
    });
    return {
      ok: true,
      applied: false,
      verified: false,
      action: 'LABEL_UPDATE_GATED',
      reason: 'Gmail label writes disabled (read-only ingestion active)'
    };
  }

  try {
    Gmail.Users.Messages.modify(
      { addLabelIds: plan.addLabelIds, removeLabelIds: plan.removeLabelIds },
      'me',
      messageId
    );
  } catch (e) {
    var errMsg = String(e && e.message ? e.message : e);
    appendAuditLog(stateSs, {
      runId: runId,
      pipeline: 'GMAIL_LABELS',
      mode: 'LIVE',
      sourceId: messageId,
      action: 'LABEL_UPDATE_ERROR',
      validationStatus: 'FAILED',
      verificationStatus: 'FAILED',
      isError: true,
      details: errMsg
    });
    return { ok: false, applied: false, verified: false, action: 'LABEL_UPDATE_ERROR', reason: errMsg };
  }

  // Post-write verification: re-read message labels and verify expected + preserved state
  var updated = Gmail.Users.Messages.get('me', messageId, { format: 'minimal' });
  var actualLabels = (updated && updated.labelIds) || [];
  var mismatches = [];

  for (var a = 0; a < plan.addLabelIds.length; a++) {
    if (actualLabels.indexOf(plan.addLabelIds[a]) === -1) {
      mismatches.push('Missing added label ' + plan.addLabelIds[a]);
    }
  }
  for (var r = 0; r < plan.removeLabelIds.length; r++) {
    if (actualLabels.indexOf(plan.removeLabelIds[r]) !== -1) {
      mismatches.push('Removed label still present ' + plan.removeLabelIds[r]);
    }
  }

  // Verify unrelated system state (UNREAD, INBOX, STARRED) preserved
  if (opts.priorLabelIds) {
    var preserved = ['UNREAD', 'INBOX', 'STARRED'];
    for (var p = 0; p < preserved.length; p++) {
      var sysLbl = preserved[p];
      var hadBefore = opts.priorLabelIds.indexOf(sysLbl) !== -1;
      var hasAfter = actualLabels.indexOf(sysLbl) !== -1;
      if (hadBefore !== hasAfter) {
        mismatches.push('System label altered unexpectedly: ' + sysLbl);
      }
    }
  }

  var verified = mismatches.length === 0;
  appendAuditLog(stateSs, {
    runId: runId,
    pipeline: 'GMAIL_LABELS',
    mode: 'LIVE',
    sourceId: messageId,
    action: verified ? 'LABEL_UPDATE_VERIFIED' : 'LABEL_VERIFICATION_FAILED',
    validationStatus: 'PASSED',
    verificationStatus: verified ? 'VERIFIED' : 'MISMATCH',
    isError: !verified,
    patchSummary: JSON.stringify({ add: plan.addLabelIds, remove: plan.removeLabelIds }),
    details: verified ? 'Verified labels and preserved system state' : mismatches.join('; ')
  });

  return {
    ok: verified,
    applied: true,
    verified: verified,
    action: verified ? 'LABEL_UPDATE_VERIFIED' : 'LABEL_VERIFICATION_FAILED',
    reason: verified ? 'Verified' : mismatches.join('; ')
  };
}

/* ==================== INCREMENTAL GMAIL INGESTION PIPELINE ==================== */

/**
 * Runs incremental Gmail ingestion via Advanced Gmail API v1 (gmail.readonly compatible).
 * - Paginates with pageToken without skipping messages across batch boundaries.
 * - Separates GMAIL_INGESTION_STATE_JSON from GMAIL_VERIFIED_CHECKPOINT_ISO.
 * - DRY_RUN never writes to Processed, Queue, Config checkpoints, production trackers, or Gmail.
 *
 * @param {Object=} options { runId, cfg, stateSs, trackerKey, now }
 * @return {Object} Metrics and dry-run preview
 */
function runGmailIngestion(options) {
  var opts = options || {};
  var cfg = opts.cfg || getConfig();
  var runId = opts.runId || ('GMAIL-' + Date.now());
  var trackerKey = opts.trackerKey || 'PRIMARY_BOARD';
  var startMs = Date.now();
  var runStartDate = opts.now instanceof Date ? opts.now : new Date();
  var stateSs = opts.stateSs || openStateSpreadsheet(cfg);
  ensureStateSchema_(stateSs, cfg);

  var metrics = {
    runId: runId,
    pipeline: 'GMAIL_INGESTION',
    mode: cfg.DRY_RUN ? 'DRY_RUN' : 'LIVE',
    trackerKey: trackerKey,
    gmailMessagesExamined: 0,
    duplicatesSkipped: 0,
    alreadyRecordedSkipped: 0,
    noiseDropped: 0,
    jobAlertsPreserved: 0,
    sentFollowUpsExamined: 0,
    queueEnqueued: 0,
    queueProcessed: 0,
    vacancyFetches: 0,
    vacancyCacheHits: 0,
    aiRequests: 0,
    aiInputTokens: 0,
    aiOutputTokens: 0,
    writesProposed: 0,
    writesApplied: 0,
    writesVerified: 0,
    errors: 0,
    durationMs: 0,
    pagesFetched: 0,
    windowComplete: false,
    ingestionCheckpointAdvanced: false,
    checkpointAdvanced: false,
    firstRunFallback: false,
    missingCareersLabels: [],
    dryRunPreview: []
  };

  // Resolve existing Careers label IDs (read-only; never creates labels)
  var labelResolution = { byName: {}, missing: [] };
  if (typeof Gmail !== 'undefined' && Gmail.Users && Gmail.Users.Labels) {
    labelResolution = resolveCareersLabels(cfg);
    metrics.missingCareersLabels = labelResolution.missing;
  }

  // Resume incomplete paginated scan if present, otherwise start fresh window from verified checkpoint
  var savedIngestion = safeJsonParse_(getStateValue(stateSs, GMAIL_INGESTION_STATE_KEY), null);
  var scanState;
  if (savedIngestion && savedIngestion.nextPageToken && savedIngestion.query && savedIngestion.runStartIso) {
    scanState = savedIngestion;
  } else {
    var checkpointIso = getStateValue(stateSs, GMAIL_VERIFIED_CHECKPOINT_KEY) || getStateValue(stateSs, GMAIL_INGESTION_CHECKPOINT_KEY);
    var qInfo = buildIncrementalGmailQuery(checkpointIso, cfg, runStartDate);
    metrics.firstRunFallback = qInfo.firstRunFallback;
    scanState = {
      scanId: runId,
      query: qInfo.query,
      windowStartIso: qInfo.windowStartIso,
      runStartIso: qInfo.runStartIso,
      nextPageToken: null,
      hadErrors: false,
      queuedInScan: 0
    };
  }

  var processedMap = loadProcessedMessageMap(stateSs);
  var trackerRows = readTrackerBoardIndex(trackerKey, cfg);
  var seenInRun = {};

  var pagesFetched = 0;
  var hasMorePages = true;

  while (
    hasMorePages &&
    pagesFetched < cfg.GMAIL_MAX_PAGES_PER_RUN &&
    metrics.gmailMessagesExamined < cfg.GMAIL_MAX_MESSAGES_PER_RUN
  ) {
    var remainingBudget = cfg.GMAIL_MAX_MESSAGES_PER_RUN - metrics.gmailMessagesExamined;
    var pageLimit = Math.min(cfg.GMAIL_PAGE_SIZE, remainingBudget);

    var listParams = { q: scanState.query, maxResults: pageLimit };
    if (scanState.nextPageToken) {
      listParams.pageToken = scanState.nextPageToken;
    }

    var listResp = Gmail.Users.Messages.list('me', listParams);
    pagesFetched++;
    metrics.pagesFetched = pagesFetched;

    var stubs = (listResp && listResp.messages) || [];
    scanState.nextPageToken = (listResp && listResp.nextPageToken) || null;
    hasMorePages = Boolean(scanState.nextPageToken);

    for (var i = 0; i < stubs.length; i++) {
      var msgId = String(stubs[i].id || '');
      if (!msgId || seenInRun[msgId]) continue;
      seenInRun[msgId] = true;

      // Deduplicate against committed LIVE Processed records (dry-run never writes there)
      if (processedMap[msgId]) {
        metrics.duplicatesSkipped++;
        continue;
      }

      metrics.gmailMessagesExamined++;

      // Stage 1: Fetch metadata ONLY (zero body read for noise)
      var metaResp = Gmail.Users.Messages.get('me', msgId, {
        format: 'metadata',
        metadataHeaders: ['From', 'To', 'Subject', 'Date', 'Message-ID']
      });
      var headers = (metaResp && metaResp.payload && metaResp.payload.headers) || [];
      var threadId = String((metaResp && metaResp.threadId) || stubs[i].threadId || '');
      var labelIds = (metaResp && metaResp.labelIds) || [];
      var from = getGmailHeader_(headers, 'From');
      var to = getGmailHeader_(headers, 'To');
      var subject = getGmailHeader_(headers, 'Subject');
      var rawDate = getGmailHeader_(headers, 'Date') || (metaResp.internalDate ? new Date(Number(metaResp.internalDate)).toUTCString() : '');
      var tzInfo = formatTimestampWithSourceTz(rawDate, cfg.REPORTING_TIMEZONE);
      var isSent = labelIds.indexOf('SENT') !== -1;

      var metaCheck = filterMessageMetadata({ from: from, to: to, subject: subject, labelIds: labelIds }, cfg);
      if (!metaCheck.keep) {
        metrics.noiseDropped++;
        // Omit noise-only items from detailed dry-run preview; retain aggregate noiseDropped count only.
        if (!cfg.DRY_RUN) {
          recordProcessedMessage(stateSs, {
            messageId: msgId,
            threadId: threadId,
            messageDateUtc: tzInfo.utcIso,
            sourceTimezone: tzInfo.sourceTimezone,
            status: 'NOISE_DROPPED',
            outcome: metaCheck.reason,
            trackerKey: trackerKey,
            leadId: ''
          }, cfg);
          processedMap[msgId] = { status: 'NOISE_DROPPED' };
        }
        continue;
      }

      // Stage 2: Fetch full message payload ONLY for kept messages
      var fullResp = Gmail.Users.Messages.get('me', msgId, { format: 'full' });
      var plainBody = extractPlainBodyFromPayload_(fullResp && fullResp.payload) || String((fullResp && fullResp.snippet) || '');
      var snippet = buildSanitizedSnippet(plainBody, cfg.GMAIL_MAX_SNIPPET_CHARS);
      var classification = classifyEmailDeterministic({
        from: from,
        subject: subject,
        snippet: snippet,
        category: metaCheck.category,
        isSent: isSent
      });

      if (classification.eventType === 'JOB_ALERT') metrics.jobAlertsPreserved++;
      if (classification.eventType === 'SENT_FOLLOW_UP') metrics.sentFollowUpsExamined++;

      var receiptUrl = 'https://mail.google.com/mail/u/0/#all/' + threadId;
      var labelPlan = planCareersLabelUpdate({ messageId: msgId, labelIds: labelIds }, classification, labelResolution, { cfg: cfg });

      // Job alerts NEVER create a Board application; route to Queue for discovery review
      if (classification.eventType === 'JOB_ALERT') {
        var alertContext = {
          messageId: msgId,
          threadId: threadId,
          receiptUrl: receiptUrl,
          eventDateUtc: tzInfo.utcIso,
          eventDateLondon: tzInfo.londonDisplay,
          sourceTimezone: tzInfo.sourceTimezone,
          from: from,
          subject: redactSensitiveTokens(subject),
          snippet: snippet,
          eventType: 'JOB_ALERT',
          labelPlan: labelPlan
        };
        if (cfg.DRY_RUN) {
          metrics.queueEnqueued++;
          scanState.queuedInScan++;
          metrics.dryRunPreview.push({
            messageId: msgId,
            threadId: threadId,
            action: 'DRY_RUN_QUEUE_JOB_ALERT',
            eventDateLondon: tzInfo.londonDisplay,
            sourceTimezone: tzInfo.sourceTimezone,
            from: from,
            subject: redactSensitiveTokens(subject),
            missingLabels: labelPlan.missingLabels
          });
        } else {
          var alertEnq = enqueuePendingItem(stateSs, {
            itemType: 'JOB_ALERT_REVIEW',
            trackerKey: trackerKey,
            sourceId: msgId,
            fingerprint: computeSha256Hex('JOB_ALERT_REVIEW|' + msgId),
            sanitizedContext: alertContext,
            validationStatus: 'NEEDS_DISCOVERY_REVIEW'
          });
          if (alertEnq.enqueued) {
            metrics.queueEnqueued++;
            scanState.queuedInScan++;
          }
          applyCareersLabelUpdate(msgId, labelPlan, { runId: runId, cfg: cfg, stateSs: stateSs, priorLabelIds: labelIds });
          recordProcessedMessage(stateSs, {
            messageId: msgId,
            threadId: threadId,
            messageDateUtc: tzInfo.utcIso,
            sourceTimezone: tzInfo.sourceTimezone,
            status: 'INGESTED_QUEUED',
            outcome: 'JOB_ALERT',
            trackerKey: trackerKey,
            leadId: ''
          }, cfg);
          processedMap[msgId] = { status: 'INGESTED_QUEUED' };
        }
        continue;
      }

      var match = matchEmailToTrackerRow(
        { messageId: msgId, from: from, to: to, subject: subject, snippet: snippet, threadId: threadId },
        trackerRows
      );

      var isUnambiguous =
        match.matchType === 'EXACT_THREAD' ||
        match.matchType === 'UNIQUE_EMPLOYER' ||
        match.matchType === 'DISAMBIGUATED_ROLE';

      if (isUnambiguous && classification.confidence === 'HIGH' && (classification.proposedStatus || classification.eventType === 'SENT_FOLLOW_UP')) {
        // Historical evidence deduplication: do not propose an update if the exact event is already recorded
        var dupCheck = isEventAlreadyRecordedInRow_(
          match.row,
          { messageId: msgId, threadId: threadId, subject: subject },
          classification,
          tzInfo
        );
        if (dupCheck.alreadyRecorded) {
          metrics.alreadyRecordedSkipped++;
          if (cfg.DRY_RUN) {
            metrics.dryRunPreview.push({
              messageId: msgId,
              action: 'ALREADY_RECORDED_NO_CHANGE',
              leadId: match.row.leadId,
              employer: match.row.employer,
              eventType: classification.eventType,
              reason: dupCheck.reason,
              eventDateLondon: tzInfo.londonDisplay,
              sourceTimezone: tzInfo.sourceTimezone,
              subject: redactSensitiveTokens(subject)
            });
          } else {
            recordProcessedMessage(stateSs, {
              messageId: msgId,
              threadId: threadId,
              messageDateUtc: tzInfo.utcIso,
              sourceTimezone: tzInfo.sourceTimezone,
              status: 'VERIFIED_COMPLETE',
              outcome: 'ALREADY_RECORDED:' + classification.eventType,
              trackerKey: trackerKey,
              leadId: match.row.leadId
            }, cfg);
            processedMap[msgId] = { status: 'VERIFIED_COMPLETE' };
          }
          continue;
        }

        var proposedPatch = buildDeterministicEmailPatch_(match.row, classification, tzInfo, receiptUrl, subject);
        var applyRes = applyOrLogTrackerPatch({
          runId: runId,
          trackerKey: trackerKey,
          leadId: match.row.leadId,
          sourceId: msgId,
          expectedRowHash: match.row.rowHash,
          patch: proposedPatch,
          stateSs: stateSs,
          cfg: cfg
        });

        metrics.writesProposed++;
        if (applyRes.applied) metrics.writesApplied++;
        if (applyRes.verified) metrics.writesVerified++;

        if (cfg.DRY_RUN) {
          metrics.dryRunPreview.push({
            messageId: msgId,
            action: applyRes.action,
            leadId: match.row.leadId,
            employer: match.row.employer,
            eventType: classification.eventType,
            eventDateLondon: tzInfo.londonDisplay,
            sourceTimezone: tzInfo.sourceTimezone,
            subject: redactSensitiveTokens(subject),
            proposedFields: Object.keys(proposedPatch),
            proposedStatus: proposedPatch.status || match.row.status,
            validationStatus: applyRes.validationStatus
          });
          if (!applyRes.ok) {
            metrics.errors++;
            scanState.hadErrors = true;
          }
        } else if (applyRes.ok) {
          var lblRes = applyCareersLabelUpdate(msgId, labelPlan, {
            runId: runId,
            cfg: cfg,
            stateSs: stateSs,
            priorLabelIds: labelIds
          });
          if (!lblRes.ok) {
            metrics.errors++;
            scanState.hadErrors = true;
          } else {
            recordProcessedMessage(stateSs, {
              messageId: msgId,
              threadId: threadId,
              messageDateUtc: tzInfo.utcIso,
              sourceTimezone: tzInfo.sourceTimezone,
              status: 'VERIFIED_COMPLETE',
              outcome: applyRes.action + ':' + classification.eventType,
              trackerKey: trackerKey,
              leadId: match.row.leadId
            }, cfg);
            processedMap[msgId] = { status: 'VERIFIED_COMPLETE' };
          }
        } else {
          scanState.hadErrors = true;
          metrics.errors++;
          enqueuePendingItem(stateSs, {
            itemType: 'GMAIL_PATCH_REVIEW',
            trackerKey: trackerKey,
            sourceId: msgId,
            fingerprint: computeSha256Hex('GMAIL_PATCH_REVIEW|' + msgId),
            sanitizedContext: {
              messageId: msgId,
              threadId: threadId,
              receiptUrl: receiptUrl,
              eventDateUtc: tzInfo.utcIso,
              eventDateLondon: tzInfo.londonDisplay,
              sourceTimezone: tzInfo.sourceTimezone,
              from: from,
              subject: redactSensitiveTokens(subject),
              snippet: snippet,
              leadId: match.row.leadId,
              failureReason: applyRes.reason
            },
            proposedPatch: proposedPatch,
            validationStatus: applyRes.validationStatus || 'FAILED'
          });
          metrics.queueEnqueued++;
          scanState.queuedInScan++;
        }
      } else {
        // Ambiguous match, unmatched employer, closed posting, or low-confidence event -> Queue for Antigravity
        var triageContext = {
          messageId: msgId,
          threadId: threadId,
          receiptUrl: receiptUrl,
          eventDateUtc: tzInfo.utcIso,
          eventDateLondon: tzInfo.londonDisplay,
          sourceTimezone: tzInfo.sourceTimezone,
          from: from,
          to: to,
          isSent: isSent,
          subject: redactSensitiveTokens(subject),
          snippet: snippet,
          deterministicEvent: classification.eventType,
          matchType: match.matchType,
          matchReason: match.reason,
          labelPlan: labelPlan,
          candidateLeads: match.candidates.map(function (c) {
            return {
              leadId: c.leadId,
              employer: c.employer,
              role: c.role,
              market: c.market,
              status: c.status,
              rowHash: c.rowHash
            };
          })
        };

        if (cfg.DRY_RUN) {
          metrics.queueEnqueued++;
          scanState.queuedInScan++;
          metrics.dryRunPreview.push({
            messageId: msgId,
            threadId: threadId,
            action: 'DRY_RUN_QUEUE_TRIAGE',
            matchType: match.matchType,
            eventType: classification.eventType,
            eventDateLondon: tzInfo.londonDisplay,
            sourceTimezone: tzInfo.sourceTimezone,
            from: from,
            subject: redactSensitiveTokens(subject),
            candidateLeads: triageContext.candidateLeads.map(function (c) { return c.leadId + ' (' + c.employer + ' - ' + c.market + ')'; })
          });
        } else {
          var enq = enqueuePendingItem(stateSs, {
            itemType: 'GMAIL_TRIAGE',
            trackerKey: trackerKey,
            sourceId: msgId,
            fingerprint: computeSha256Hex('GMAIL_TRIAGE|' + msgId),
            sanitizedContext: triageContext,
            proposedPatch: null,
            validationStatus: 'NEEDS_ANALYSIS'
          });
          if (enq.enqueued) {
            metrics.queueEnqueued++;
            scanState.queuedInScan++;
          }
          recordProcessedMessage(stateSs, {
            messageId: msgId,
            threadId: threadId,
            messageDateUtc: tzInfo.utcIso,
            sourceTimezone: tzInfo.sourceTimezone,
            status: 'INGESTED_QUEUED',
            outcome: match.matchType + ':' + classification.eventType,
            trackerKey: trackerKey,
            leadId: match.row ? match.row.leadId : ''
          }, cfg);
          processedMap[msgId] = { status: 'INGESTED_QUEUED' };
        }
      }
    }
  }

  metrics.windowComplete = !scanState.nextPageToken;

  // Separate ingestion checkpoint from verified completion checkpoint (NEVER mutate in DRY_RUN)
  if (!cfg.DRY_RUN) {
    if (scanState.nextPageToken) {
      setStateValue(stateSs, GMAIL_INGESTION_STATE_KEY, JSON.stringify(scanState), 'Incomplete paginated scan; resume next run');
    } else {
      setStateValue(stateSs, GMAIL_INGESTION_STATE_KEY, '', 'Scan window complete');
      if (!scanState.hadErrors && metrics.errors === 0) {
        // Ingestion checkpoint advances when all pages were ingested cleanly (even if items were queued)
        metrics.ingestionCheckpointAdvanced = advanceCheckpointIfVerified(
          stateSs,
          GMAIL_INGESTION_CHECKPOINT_KEY,
          scanState.runStartIso,
          true,
          cfg,
          'Full-window ingestion complete (' + runId + ', queued=' + (scanState.queuedInScan || 0) + ')'
        );

        // Verified completion checkpoint advances ONLY when ingestion is complete AND zero unresolved
        // Gmail-originated queue items remain (covers all non-terminal statuses, ignores vacancy items)
        var cpReconcile = reconcileGmailVerifiedCheckpoint(stateSs, cfg, {
          runId: runId,
          targetCheckpointIso: scanState.runStartIso
        });
        metrics.checkpointAdvanced = cpReconcile.advanced;
        metrics.unresolvedGmailQueueCount = cpReconcile.unresolvedCount;
      }
    }
  }

  metrics.durationMs = Date.now() - startMs;
  metrics.details = 'Window ' + scanState.windowStartIso + ' -> ' + scanState.runStartIso +
    ' | pages=' + pagesFetched + ' | complete=' + metrics.windowComplete +
    (metrics.firstRunFallback ? ' | FIRST_RUN_FALLBACK' : '');
  appendUsageMetrics(stateSs, metrics);
  return metrics;
}

/**
 * Constructs a minimal, idempotent deterministic patch for an unambiguous Gmail event.
 * Distinguishes sent follow-ups from received updates; retains source timezone + Europe/London date.
 */
function buildDeterministicEmailPatch_(row, classification, tzInfo, receiptUrl, subject) {
  var dateStr = tzInfo.utcIso ? formatIsoDateUtc(tzInfo.utcIso) : formatIsoDateUtc(new Date());
  var tzNote = tzInfo.sourceTimezone && tzInfo.sourceTimezone !== 'UNSPECIFIED'
    ? (' [' + tzInfo.londonDisplay + ' / src ' + tzInfo.sourceTimezone + ']')
    : '';
  var prefix = classification.eventType === 'SENT_FOLLOW_UP' ? 'Sent follow-up' : ('Gmail update (' + classification.eventType + ')');
  var noteLine = dateStr + ': ' + prefix + tzNote + ' — ' + redactSensitiveTokens(String(subject || '')).slice(0, 120);
  var existingNotes = String(row.outcomeNotes || '').trim();

  // Idempotent note append: avoid duplicating identical noteLine
  var combinedNotes = existingNotes.indexOf(noteLine) !== -1
    ? existingNotes
    : (existingNotes ? (existingNotes + ' | ' + noteLine) : noteLine);

  var patch = { outcomeNotes: combinedNotes };

  if (classification.proposedStatus) {
    patch.status = classification.proposedStatus;
  }
  if (classification.eventType === 'APPLICATION_RECEIPT' && !row.appliedOn) {
    patch.appliedOn = dateStr;
  }
  if (classification.eventType === 'SENT_FOLLOW_UP') {
    patch.followUpOn = dateStr;
  }
  if (!row.receiptContact && receiptUrl) {
    patch.receiptContact = receiptUrl;
  }

  return patch;
}

/**
 * Historical evidence deduplication: determines if an email event is already recorded
 * on the target tracker row via message ID, thread ID, embedded rich-text links,
 * or matching date + status + event semantics in existing manual notes.
 * Prevents duplicate notes with different wording while preserving manual notes.
 *
 * @param {Object} row Tracker row from readTrackerBoardIndex()
 * @param {{messageId: string, threadId: string, subject: string}} msg
 * @param {{eventType: string, proposedStatus: string|null}} classification
 * @param {{utcIso: string, londonDisplay: string}} tzInfo
 * @return {{alreadyRecorded: boolean, reason: string}}
 */
function isEventAlreadyRecordedInRow_(row, msg, classification, tzInfo) {
  var notes = String(row.outcomeNotes || '');
  var notesLower = notes.toLowerCase();
  var receiptBlob = String(row.receiptContact || '') + ' ' + (row.receiptLinks || []).join(' ');

  // 1. Exact message ID already embedded in Receipt / contact links or notes
  if (msg.messageId && (receiptBlob.indexOf(msg.messageId) !== -1 || notes.indexOf(msg.messageId) !== -1)) {
    return { alreadyRecorded: true, reason: 'EXACT_MESSAGE_ID_PRESENT' };
  }

  // 2. Date-variant + event-semantics match against existing manual notes / dates / status
  var dateVariants = buildDateVariants_(tzInfo.utcIso);
  var dateHitInNotes = false;
  for (var i = 0; i < dateVariants.length; i++) {
    if (notesLower.indexOf(dateVariants[i]) !== -1) {
      dateHitInNotes = true;
      break;
    }
  }

  var appliedOnLower = String(row.appliedOn || '').toLowerCase();
  var followUpOnLower = String(row.followUpOn || '').toLowerCase();
  var dateHitInApplied = false;
  var dateHitInFollowUp = false;
  for (var j = 0; j < dateVariants.length; j++) {
    if (appliedOnLower && appliedOnLower.indexOf(dateVariants[j]) !== -1) dateHitInApplied = true;
    if (followUpOnLower && followUpOnLower.indexOf(dateVariants[j]) !== -1) dateHitInFollowUp = true;
  }

  var ev = classification.eventType;
  var status = String(row.status || '');

  if (ev === 'APPLICATION_RECEIPT') {
    var progressedStatuses = ['Applied', 'Interview / active lead', 'Offer', 'Rejected', 'Withdrawn'];
    if (progressedStatuses.indexOf(status) !== -1) {
      if (dateHitInApplied || (dateHitInNotes && /receipt|applied|submitted|received|acknowledg/.test(notesLower))) {
        return { alreadyRecorded: true, reason: 'RECEIPT_ALREADY_RECORDED_BY_DATE_AND_STATUS' };
      }
    }
  }

  if (ev === 'REJECTION' && status === 'Rejected') {
    if (dateHitInNotes && /ineligib|declin|reject|unsuccessful|not moving forward|feedback/.test(notesLower)) {
      return { alreadyRecorded: true, reason: 'REJECTION_ALREADY_RECORDED_BY_DATE_AND_NOTES' };
    }
  }

  if (ev === 'WITHDRAWN' && status === 'Withdrawn') {
    if (dateHitInNotes && /withdraw/.test(notesLower)) {
      return { alreadyRecorded: true, reason: 'WITHDRAWAL_ALREADY_RECORDED_BY_DATE_AND_NOTES' };
    }
  }

  if (ev === 'OFFER' && status === 'Offer') {
    if (dateHitInNotes && /offer/.test(notesLower)) {
      return { alreadyRecorded: true, reason: 'OFFER_ALREADY_RECORDED_BY_DATE_AND_NOTES' };
    }
  }

  if ((ev === 'INTERVIEW' || ev === 'ASSESSMENT') && status === 'Interview / active lead') {
    if (dateHitInNotes && /interview|assessment|simulation|hirevue|coding/.test(notesLower)) {
      return { alreadyRecorded: true, reason: 'INTERVIEW_OR_ASSESSMENT_ALREADY_RECORDED' };
    }
  }

  if (ev === 'SENT_FOLLOW_UP') {
    if (dateHitInFollowUp || (dateHitInNotes && /follow[\s\-]?up|replied|clarification|sent/.test(notesLower))) {
      return { alreadyRecorded: true, reason: 'SENT_FOLLOW_UP_ALREADY_RECORDED' };
    }
  }

  return { alreadyRecorded: false, reason: 'NEW_EVENT' };
}

/**
 * Generates lowercase date string variants for matching manual notes (ISO, short month, full month).
 * Example for 2026-12-23 -> ["2026-12-23", "23 dec 2026", "23 december 2026", "dec 23, 2026", "december 23, 2026"].
 */
function buildDateVariants_(utcIso) {
  if (!utcIso) return [];
  var d = new Date(utcIso);
  if (isNaN(d.getTime())) return [];
  var y = d.getUTCFullYear();
  var mIdx = d.getUTCMonth();
  var day = d.getUTCDate();
  var dayPad = ('0' + day).slice(-2);
  var monPad = ('0' + (mIdx + 1)).slice(-2);
  var shortMonths = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  var fullMonths = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  var sm = shortMonths[mIdx];
  var fm = fullMonths[mIdx];

  return [
    y + '-' + monPad + '-' + dayPad,
    day + ' ' + sm + ' ' + y,
    dayPad + ' ' + sm + ' ' + y,
    day + ' ' + fm + ' ' + y,
    dayPad + ' ' + fm + ' ' + y,
    sm + ' ' + day + ', ' + y,
    fm + ' ' + day + ', ' + y
  ];
}
