/**
 * Sheets.gs — Targeted spreadsheet reads, deterministic validation,
 * formula-injection neutralization, optimistic concurrency checks,
 * dry-run logging, and post-write verification.
 */

/**
 * Performs a targeted read of active rows in a tracker's Board tab.
 * Never reads empty trailing rows beyond getLastRow().
 *
 * @param {string} trackerKey e.g. 'PRIMARY_BOARD'
 * @param {Object=} cfg
 * @return {Array<Object>} Normalized board row index with rowNumber and rowHash
 */
function readTrackerBoardIndex(trackerKey, cfg) {
  var config = cfg || getConfig();
  var schema = getTrackerSchema(trackerKey, config);
  var ss = SpreadsheetApp.openById(schema.spreadsheetId);
  var sheet = ss.getSheetByName(schema.boardSheet);
  if (!sheet) {
    throw new Error('Board sheet not found: ' + schema.boardSheet + ' in ' + schema.name);
  }

  var lastRow = sheet.getLastRow();
  if (lastRow < schema.boardDataStartRow) return [];

  var numRows = lastRow - schema.boardDataStartRow + 1;
  var range = sheet.getRange(schema.boardDataStartRow, 1, numRows, schema.boardLastCol);
  var values = range.getValues();
  var richReceiptLinks = extractColumnLinks_(sheet, schema.boardDataStartRow, schema.boardColumns.receiptContact, numRows);
  var cols = schema.boardColumns;
  var rows = [];

  for (var i = 0; i < values.length; i++) {
    var r = values[i];
    var leadId = String(r[cols.leadId - 1] || '').trim();
    if (!leadId) continue;

    rows.push({
      trackerKey: trackerKey,
      rowNumber: schema.boardDataStartRow + i,
      leadId: leadId,
      priority: String(r[cols.priority - 1] || '').trim(),
      employer: String(r[cols.employer - 1] || '').trim(),
      role: String(r[cols.role - 1] || '').trim(),
      status: String(r[cols.status - 1] || '').trim(),
      nextAction: String(r[cols.nextAction - 1] || '').trim(),
      reviewOn: formatCellDateOrText_(r[cols.reviewOn - 1]),
      appliedOn: formatCellDateOrText_(r[cols.appliedOn - 1]),
      followUpOn: formatCellDateOrText_(r[cols.followUpOn - 1]),
      resumeVersion: String(r[cols.resumeVersion - 1] || '').trim(),
      receiptContact: cols.receiptContact ? String(r[cols.receiptContact - 1] || '').trim() : '',
      receiptLinks: richReceiptLinks[i] || [],
      outcomeNotes: String(r[cols.outcomeNotes - 1] || '').trim(),
      market: String(r[cols.market - 1] || '').trim(),
      applicationPortal: String(r[cols.applicationPortal - 1] || '').trim(),
      rowHash: computeRowHash_(r)
    });
  }

  return rows;
}

/**
 * Performs a targeted read of official vacancy URLs from a tracker's Research tab.
 *
 * @param {string} trackerKey
 * @param {Object=} cfg
 * @return {Array<Object>}
 */
function readTrackerResearchSources(trackerKey, cfg) {
  var config = cfg || getConfig();
  var schema = getTrackerSchema(trackerKey, config);
  var ss = SpreadsheetApp.openById(schema.spreadsheetId);
  var sheet = ss.getSheetByName(schema.researchSheet);
  if (!sheet) {
    throw new Error('Research sheet not found: ' + schema.researchSheet + ' in ' + schema.name);
  }

  var lastRow = sheet.getLastRow();
  if (lastRow < schema.researchDataStartRow) return [];

  var numRows = lastRow - schema.researchDataStartRow + 1;
  var values = sheet.getRange(schema.researchDataStartRow, 1, numRows, schema.researchLastCol).getValues();
  var cols = schema.researchColumns;
  var sources = [];

  for (var i = 0; i < values.length; i++) {
    var r = values[i];
    var leadId = String(r[cols.leadId - 1] || '').trim();
    var officialUrl = String(r[cols.officialSource - 1] || '').trim();
    if (!leadId || !/^https?:\/\//i.test(officialUrl)) continue;

    sources.push({
      trackerKey: trackerKey,
      discoverySkill: schema.discoverySkill,
      rowNumber: schema.researchDataStartRow + i,
      leadId: leadId,
      decision: String(r[cols.decision - 1] || '').trim(),
      checkedOn: formatCellDateOrText_(r[cols.checkedOn - 1]),
      officialUrl: officialUrl
    });
  }

  return sources;
}

/**
 * Deterministically validates a proposed patch against schema, safety rules,
 * protected terminal statuses, formula-injection safety, and sensitive-token redaction.
 *
 * @param {Object} existingRow Current row snapshot from tracker
 * @param {Object} patch Proposed field updates
 * @param {Object} schema Tracker schema
 * @param {Object} cfg Effective config
 * @return {{valid: boolean, errors: Array<string>, sanitizedPatch: Object}}
 */
function validateProposedChange(existingRow, patch, schema, cfg) {
  var errors = [];
  var sanitized = {};

  if (!existingRow || !existingRow.leadId) {
    errors.push('Missing target row or leadId');
    return { valid: false, errors: errors, sanitizedPatch: {} };
  }
  if (!patch || typeof patch !== 'object') {
    errors.push('Patch must be a non-null object');
    return { valid: false, errors: errors, sanitizedPatch: {} };
  }

  var patchKeys = Object.keys(patch);
  if (patchKeys.length === 0) {
    errors.push('Patch contains no fields');
    return { valid: false, errors: errors, sanitizedPatch: {} };
  }

  var writableSet = {};
  for (var w = 0; w < schema.writableBoardFields.length; w++) {
    writableSet[schema.writableBoardFields[w]] = true;
  }

  for (var i = 0; i < patchKeys.length; i++) {
    var field = patchKeys[i];
    var val = patch[field];

    if (field === 'market') {
      errors.push('Market/location cannot be auto-modified without explicit portal/role verification');
      continue;
    }
    if (!writableSet[field] || !schema.boardColumns[field]) {
      errors.push('Field not writable on ' + schema.key + ': ' + field);
      continue;
    }
    if (val === undefined || val === null) continue;

    var strVal = String(val).trim();

    // Reject if sensitive token was leaked into proposed value
    if (redactSensitiveTokens(strVal) !== strVal) {
      errors.push('Rejected sensitive token in field: ' + field);
      continue;
    }

    // Reject formula injection attempts on text fields (write imported text as literal data only)
    if (/^[=+\-@]/.test(strVal)) {
      errors.push('Rejected formula-like prefix in field: ' + field);
      continue;
    }

    if (field === 'status') {
      if (schema.allowedStatuses.indexOf(strVal) === -1) {
        errors.push('Invalid status value: ' + strVal);
        continue;
      }
      if (
        cfg.PROTECTED_TERMINAL_STATUSES.indexOf(existingRow.status) !== -1 &&
        strVal !== existingRow.status
      ) {
        errors.push(
          'Protected terminal status "' + existingRow.status + '" cannot be overwritten with "' + strVal + '"'
        );
        continue;
      }
    }

    if (field === 'receiptContact' && strVal && !/^https:\/\/mail\.google\.com\/mail\//i.test(strVal)) {
      errors.push('receiptContact must be a valid Gmail web URL');
      continue;
    }

    if ((field === 'appliedOn' || field === 'reviewOn' || field === 'followUpOn') && strVal) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(strVal) && !/^\d{1,2}\s+[A-Za-z]{3}\s+\d{4}$/.test(strVal)) {
        errors.push('Invalid date format for ' + field + ': ' + strVal);
        continue;
      }
    }

    if (field === 'outcomeNotes' && strVal.length > 2000) {
      strVal = strVal.slice(0, 2000);
    }

    sanitized[field] = strVal;
  }

  if (Object.keys(sanitized).length === 0 && errors.length === 0) {
    errors.push('No valid non-empty updates remained after validation');
  }

  return {
    valid: errors.length === 0,
    errors: errors,
    sanitizedPatch: sanitized
  };
}

/**
 * Validates, checks concurrency, and either logs (DRY_RUN) or applies + verifies (LIVE)
 * a targeted cell-level update on a production tracker row.
 *
 * @param {Object} params { runId, trackerKey, leadId, sourceId, expectedRowHash, patch, stateSs, cfg }
 * @return {{ok: boolean, applied: boolean, verified: boolean, action: string, validationStatus: string, reason: string}}
 */
function applyOrLogTrackerPatch(params) {
  var cfg = params.cfg || getConfig();
  var schema = getTrackerSchema(params.trackerKey, cfg);
  var stateSs = params.stateSs || openStateSpreadsheet(cfg);
  var mode = cfg.DRY_RUN ? 'DRY_RUN' : 'LIVE';

  var ss = SpreadsheetApp.openById(schema.spreadsheetId);
  var sheet = ss.getSheetByName(schema.boardSheet);
  var currentRow = findRowByLeadId_(sheet, schema, params.leadId);

  if (!currentRow) {
    appendAuditLog(stateSs, {
      runId: params.runId,
      pipeline: 'SHEETS',
      mode: mode,
      trackerKey: params.trackerKey,
      leadId: params.leadId,
      sourceId: params.sourceId,
      action: 'ABORT_MISSING_ROW',
      validationStatus: 'FAILED',
      verificationStatus: 'SKIPPED',
      isError: true,
      patchSummary: JSON.stringify(params.patch || {}),
      details: 'Lead ID not found in ' + schema.name
    });
    return {
      ok: false,
      applied: false,
      verified: false,
      action: 'ABORT_MISSING_ROW',
      validationStatus: 'FAILED',
      reason: 'Lead ID not found'
    };
  }

  if (params.expectedRowHash && currentRow.rowHash !== params.expectedRowHash) {
    appendAuditLog(stateSs, {
      runId: params.runId,
      pipeline: 'SHEETS',
      mode: mode,
      trackerKey: params.trackerKey,
      leadId: params.leadId,
      sourceId: params.sourceId,
      action: 'CONFLICT_ABORT',
      validationStatus: 'CONFLICT',
      verificationStatus: 'SKIPPED',
      isError: true,
      patchSummary: JSON.stringify(params.patch || {}),
      details: 'Concurrent edit detected: expected rowHash ' + params.expectedRowHash + ' != current ' + currentRow.rowHash
    });
    return {
      ok: false,
      applied: false,
      verified: false,
      action: 'CONFLICT_ABORT',
      validationStatus: 'CONFLICT',
      reason: 'CONCURRENT_EDIT_DETECTED'
    };
  }

  var validation = validateProposedChange(currentRow, params.patch, schema, cfg);
  if (!validation.valid) {
    appendAuditLog(stateSs, {
      runId: params.runId,
      pipeline: 'SHEETS',
      mode: mode,
      trackerKey: params.trackerKey,
      leadId: params.leadId,
      sourceId: params.sourceId,
      action: 'VALIDATION_REJECTED',
      validationStatus: 'REJECTED',
      verificationStatus: 'SKIPPED',
      isError: true,
      patchSummary: JSON.stringify(params.patch || {}),
      details: validation.errors.join('; ')
    });
    return {
      ok: false,
      applied: false,
      verified: false,
      action: 'VALIDATION_REJECTED',
      validationStatus: 'REJECTED',
      reason: validation.errors.join('; ')
    };
  }

  var sanitizedPatch = validation.sanitizedPatch;

  if (cfg.DRY_RUN || !cfg.ALLOW_LIVE_WRITES) {
    appendAuditLog(stateSs, {
      runId: params.runId,
      pipeline: 'SHEETS',
      mode: 'DRY_RUN',
      trackerKey: params.trackerKey,
      leadId: params.leadId,
      sourceId: params.sourceId,
      action: 'DRY_RUN_PROPOSAL',
      validationStatus: 'PASSED',
      verificationStatus: 'DRY_RUN_NO_WRITE',
      patchSummary: JSON.stringify(sanitizedPatch),
      details: 'Would update row ' + currentRow.rowNumber + ' on ' + schema.name
    });
    return {
      ok: true,
      applied: false,
      verified: false,
      action: 'DRY_RUN_PROPOSAL',
      validationStatus: 'PASSED',
      reason: 'Dry-run logged'
    };
  }

  var fields = Object.keys(sanitizedPatch);
  for (var i = 0; i < fields.length; i++) {
    var field = fields[i];
    var colIndex = schema.boardColumns[field];
    sheet.getRange(currentRow.rowNumber, colIndex, 1, 1).setValue(sanitizedPatch[field]);
  }
  if (typeof SpreadsheetApp.flush === 'function') {
    SpreadsheetApp.flush();
  }

  // Post-write verification
  var mismatches = [];
  for (var j = 0; j < fields.length; j++) {
    var f = fields[j];
    var cIdx = schema.boardColumns[f];
    var actualRaw = sheet.getRange(currentRow.rowNumber, cIdx, 1, 1).getValue();
    var actualNorm = formatCellDateOrText_(actualRaw);
    var expectedNorm = String(sanitizedPatch[f]);
    if (actualNorm !== expectedNorm) {
      mismatches.push(f + ': expected "' + expectedNorm + '" got "' + actualNorm + '"');
    }
  }

  var verified = mismatches.length === 0;
  appendAuditLog(stateSs, {
    runId: params.runId,
    pipeline: 'SHEETS',
    mode: 'LIVE',
    trackerKey: params.trackerKey,
    leadId: params.leadId,
    sourceId: params.sourceId,
    action: verified ? 'LIVE_WRITE_VERIFIED' : 'LIVE_WRITE_VERIFICATION_FAILED',
    validationStatus: 'PASSED',
    verificationStatus: verified ? 'VERIFIED' : 'MISMATCH',
    isError: !verified,
    patchSummary: JSON.stringify(sanitizedPatch),
    details: verified ? ('Row ' + currentRow.rowNumber + ' verified') : mismatches.join('; ')
  });

  return {
    ok: verified,
    applied: true,
    verified: verified,
    action: verified ? 'LIVE_WRITE_VERIFIED' : 'LIVE_WRITE_VERIFICATION_FAILED',
    validationStatus: 'PASSED',
    reason: verified ? 'Verified' : ('POST_WRITE_VERIFICATION_FAILED: ' + mismatches.join('; '))
  };
}

function findRowByLeadId_(sheet, schema, leadId) {
  var lastRow = sheet.getLastRow();
  if (lastRow < schema.boardDataStartRow) return null;

  var numRows = lastRow - schema.boardDataStartRow + 1;
  var idCol = sheet.getRange(schema.boardDataStartRow, schema.boardColumns.leadId, numRows, 1).getValues();
  var targetRowNum = -1;
  for (var i = 0; i < idCol.length; i++) {
    if (String(idCol[i][0] || '').trim() === String(leadId).trim()) {
      targetRowNum = schema.boardDataStartRow + i;
      break;
    }
  }
  if (targetRowNum === -1) return null;

  var r = sheet.getRange(targetRowNum, 1, 1, schema.boardLastCol).getValues()[0];
  var cols = schema.boardColumns;
  return {
    trackerKey: schema.key,
    rowNumber: targetRowNum,
    leadId: String(r[cols.leadId - 1] || '').trim(),
    employer: String(r[cols.employer - 1] || '').trim(),
    role: String(r[cols.role - 1] || '').trim(),
    status: String(r[cols.status - 1] || '').trim(),
    nextAction: String(r[cols.nextAction - 1] || '').trim(),
    reviewOn: formatCellDateOrText_(r[cols.reviewOn - 1]),
    appliedOn: formatCellDateOrText_(r[cols.appliedOn - 1]),
    followUpOn: formatCellDateOrText_(r[cols.followUpOn - 1]),
    receiptContact: cols.receiptContact ? String(r[cols.receiptContact - 1] || '').trim() : '',
    outcomeNotes: String(r[cols.outcomeNotes - 1] || '').trim(),
    market: String(r[cols.market - 1] || '').trim(),
    rowHash: computeRowHash_(r)
  };
}

function computeRowHash_(rowValues) {
  var normalized = [];
  for (var i = 0; i < rowValues.length; i++) {
    normalized.push(formatCellDateOrText_(rowValues[i]));
  }
  return computeSha256Hex(normalized.join('|')).slice(0, 16);
}

function formatCellDateOrText_(val) {
  if (val === null || val === undefined || val === '') return '';
  if (val instanceof Date) {
    return formatIsoDateUtc(val);
  }
  return String(val).trim();
}

/**
 * Extracts embedded rich-text hyperlinks from a single column (e.g., Receipt / contact)
 * so message/thread IDs hidden behind display text like "Receipt | Final reply" are visible for deduplication.
 */
function extractColumnLinks_(sheet, startRow, colIndex, numRows) {
  var result = [];
  if (!colIndex || numRows <= 0) return result;
  var colRange = sheet.getRange(startRow, colIndex, numRows, 1);
  if (typeof colRange.getRichTextValues !== 'function') {
    return result;
  }
  try {
    var richVals = colRange.getRichTextValues();
    for (var i = 0; i < richVals.length; i++) {
      var links = [];
      var rt = richVals[i] && richVals[i][0];
      if (rt) {
        var topUrl = typeof rt.getLinkUrl === 'function' ? rt.getLinkUrl() : null;
        if (topUrl) links.push(String(topUrl));
        if (typeof rt.getRuns === 'function') {
          var runs = rt.getRuns() || [];
          for (var j = 0; j < runs.length; j++) {
            var runUrl = runs[j] && typeof runs[j].getLinkUrl === 'function' ? runs[j].getLinkUrl() : null;
            if (runUrl && links.indexOf(String(runUrl)) === -1) {
              links.push(String(runUrl));
            }
          }
        }
      }
      result.push(links);
    }
  } catch (e) {
    return result;
  }
  return result;
}
