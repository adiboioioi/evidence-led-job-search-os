/**
 * Tests.gs — 100% synthetic mocked regression test suite (zero personal data).
 * Runnable directly in Google Apps Script via runAllTests() or locally via node gas/run-tests-local.js.
 */

function runAllTests() {
  var tests = [
    testGmailAdvancedApiOverlapAndDedup,
    testStateSpreadsheetReconciliationPreservesData,
    testReportingTimezoneRetainsSourceTimezone,
    testDryRunDoesNotCommitProcessedOrSkipLive,
    testPaginationAndBatchCapWithoutSkipping,
    testSentFollowUpAndJobAlertsNotDroppedAsNoise,
    testPrivateAssessmentTokenRedactionAndFormulaInjection,
    testAmbiguousEmployerMatchQueuedNotWritten,
    testProtectedTerminalStatusGuardrail,
    testConcurrentEditAbortsWrite,
    testPostWriteVerificationFailureBlocksCheckpoint,
    testPrivateSheetsProposalHandoffEndToEnd,
    testApprovalGatedCareersLabels,
    testVacancyMonitoringCacheAndDiscoveryBoundary,
    testAiNeverCalledWhenQueueEmptyOrAntigravityMode,
    testAiProposalValidatedAndBudgetCapped,
    testTriggerInstallBlockedByDefault,
    testDecodeByteArrayAndBase64UrlPayloads,
    testHistoricalEvidenceDedupPreventsDuplicateNotes,
    testExplicitRejectionEvidenceRequired,
    testDryRunOmitsNoiseFromPreviewAndRetainsCount,
    testUnresolvedQueueStatusesBlockVerifiedCheckpoint,
    testPrematureVerifiedCheckpointRepairedWithoutDeletingData,
    testVerifiedCheckpointAdvancesAfterAllGmailItemsResolved
  ];

  var results = [];
  var passed = 0;
  var failed = 0;

  for (var i = 0; i < tests.length; i++) {
    var fn = tests[i];
    try {
      fn();
      passed++;
      results.push({ name: fn.name, ok: true });
    } catch (e) {
      failed++;
      results.push({ name: fn.name, ok: false, error: String(e && e.stack ? e.stack : e) });
    }
  }

  var summary = { passed: passed, failed: failed, total: tests.length, results: results };
  if (typeof Logger !== 'undefined' && Logger.log) {
    Logger.log(JSON.stringify(summary, null, 2));
  }
  return summary;
}

function assertEqual_(actual, expected, label) {
  if (actual !== expected) {
    throw new Error((label || 'assertEqual') + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}

function assertTrue_(cond, label) {
  if (!cond) {
    throw new Error((label || 'assertTrue') + ': condition was false');
  }
}

function createMockSheet_(name, initialRows) {
  var data = (initialRows || []).map(function (r) { return r.slice(); });
  var writeInterceptor = null;

  return {
    _name: name,
    _data: data,
    setWriteInterceptor: function (fn) { writeInterceptor = fn; },
    getName: function () { return name; },
    getLastRow: function () { return data.length; },
    setFrozenRows: function () {},
    appendRow: function (row) { data.push(row.slice()); },
    getRange: function (row, col, numRows, numCols) {
      var rCount = numRows || 1;
      var cCount = numCols || 1;
      return {
        getValues: function () {
          var out = [];
          for (var r = 0; r < rCount; r++) {
            var line = [];
            var srcRow = data[row - 1 + r] || [];
            for (var c = 0; c < cCount; c++) {
              line.push(srcRow[col - 1 + c] !== undefined ? srcRow[col - 1 + c] : '');
            }
            out.push(line);
          }
          return out;
        },
        getValue: function () {
          var srcRow = data[row - 1] || [];
          return srcRow[col - 1] !== undefined ? srcRow[col - 1] : '';
        },
        setValues: function (vals) {
          for (var r = 0; r < vals.length; r++) {
            var targetRowIdx = row - 1 + r;
            while (data.length <= targetRowIdx) data.push([]);
            for (var c = 0; c < vals[r].length; c++) {
              data[targetRowIdx][col - 1 + c] = vals[r][c];
            }
          }
        },
        setValue: function (val) {
          var targetRowIdx = row - 1;
          while (data.length <= targetRowIdx) data.push([]);
          var finalVal = writeInterceptor ? writeInterceptor(row, col, val) : val;
          data[targetRowIdx][col - 1] = finalVal;
        }
      };
    }
  };
}

function createMockSpreadsheet_(id, initialSheets) {
  var sheets = {};
  var names = Object.keys(initialSheets || {});
  for (var i = 0; i < names.length; i++) {
    sheets[names[i]] = createMockSheet_(names[i], initialSheets[names[i]]);
  }
  return {
    getId: function () { return id; },
    getSheetByName: function (name) { return sheets[name] || null; },
    getSheetNames: function () { return Object.keys(sheets); },
    insertSheet: function (name) {
      sheets[name] = createMockSheet_(name, []);
      return sheets[name];
    }
  };
}

function createMockStateSheet_() {
  return createMockSpreadsheet_('MOCK_STATE_SHEET_ID', {
    Queue: [],
    Processed: [],
    VacancyCache: [],
    RunLog: [],
    Config: []
  });
}

function createMockTrackerSheet_() {
  var board = [
    ['Lead ID', 'Priority', 'Employer', 'Role', 'Status', 'Next action', 'Review on', 'Applied on', 'Follow-up on', 'Resume version', 'Receipt / contact', 'Outcome / notes', 'Market', 'Application portal'],
    ['JOB-001', '1 - Core', 'Acme Corp', '2027 Platform Engineering Internship', 'Ready to apply', 'Submit form', '', '', '', 'Lane A', '', '', 'Region A', 'https://careers.acme.example/jobs/101'],
    ['JOB-002', '2 - Stretch', 'Globex', '2027 Software Internship City A', 'Watchlist', 'Compare locations', '', '', '', 'Lane B', '', '', 'City A', 'https://boards.greenhouse.io/globex/jobs/201'],
    ['JOB-003', '2 - Stretch', 'Globex', '2027 Software Internship City B', 'Watchlist', 'Compare locations', '', '', '', 'Lane B', '', '', 'City B', 'https://boards.greenhouse.io/globex/jobs/202'],
    ['JOB-004', 'History', 'Initech', 'Systems Operations Placement', 'Withdrawn', 'Archive', '', '2026-09-21', '', '', 'https://mail.google.com/mail/u/0/#all/thread-initech-1', 'Manually withdrawn', 'Region A', '']
  ];
  var research = [
    ['Lead ID', 'Decision', 'Fit assessment', 'Role family', 'Location / commute', 'Timing / duration', 'Min pay', 'Max pay', 'Pay basis', 'Benefits / growth', 'Eligibility / gaps', 'Resume lane', 'Cover-letter angle', 'Deadline / date evidence', 'Checked on', 'Source / portal credibility', 'Application reference', 'Official source', 'Supporting sources', 'Market'],
    ['JOB-001', 'Apply', 'Strong', 'Platform', 'City A', '10 weeks', '', '', '', '', '', 'Lane A', 'Lead with reliability project', '2027-01-31', '2026-12-20', 'Official', '', 'https://careers.acme.example/jobs/101', '', 'Region A']
  ];
  return createMockSpreadsheet_('MOCK_TRACKER_SHEET_ID', { Board: board, Research: research });
}

function testCfg_(extra) {
  var base = {
    STATE_SPREADSHEET_ID: 'MOCK_STATE_SHEET_ID',
    TRACKER_SPREADSHEET_ID: 'MOCK_TRACKER_SHEET_ID',
    REPORTING_TIMEZONE: 'Europe/London'
  };
  if (extra) {
    var keys = Object.keys(extra);
    for (var i = 0; i < keys.length; i++) base[keys[i]] = extra[keys[i]];
  }
  return getConfig(base);
}

function toBase64Url_(text) {
  var bytes = Utilities.newBlob(String(text || '')).getBytes();
  return Utilities.base64EncodeWebSafe(bytes);
}

function createMockGmailApi_(messagesById, listPages, labels) {
  var fullGetCounts = {};
  var modifyCalls = [];
  var capturedListParams = [];
  var labelList = labels || [
    { id: 'Label_20', name: 'Careers' },
    { id: 'Label_21', name: 'Careers/01 Action required' },
    { id: 'Label_22', name: 'Careers/02 Assessments and interviews' },
    { id: 'Label_23', name: 'Careers/03 Applications and updates' },
    { id: 'Label_24', name: 'Careers/04 Outcomes' },
    { id: 'Label_25', name: 'Careers/05 Closed postings' },
    { id: 'Label_27', name: 'Careers/06 Job alerts' }
  ];

  return {
    _fullGetCounts: fullGetCounts,
    _modifyCalls: modifyCalls,
    _capturedListParams: capturedListParams,
    Users: {
      Labels: { list: function () { return { labels: labelList }; } },
      Messages: {
        list: function (userId, params) {
          capturedListParams.push(params);
          var token = params && params.pageToken ? params.pageToken : 'PAGE_0';
          return listPages[token] || { messages: [] };
        },
        get: function (userId, msgId, params) {
          var m = messagesById[msgId];
          var fmt = (params && params.format) || 'full';
          if (fmt === 'minimal') return { id: m.id, threadId: m.threadId, labelIds: (m.labelIds || []).slice() };
          var headers = [
            { name: 'From', value: m.from || '' },
            { name: 'To', value: m.to || '' },
            { name: 'Subject', value: m.subject || '' },
            { name: 'Date', value: m.date || 'Tue, 22 Dec 2026 11:31:30 -0800 (PST)' }
          ];
          if (fmt === 'metadata') return { id: m.id, threadId: m.threadId, labelIds: (m.labelIds || []).slice(), payload: { headers: headers } };
          fullGetCounts[msgId] = (fullGetCounts[msgId] || 0) + 1;
          return {
            id: m.id,
            threadId: m.threadId,
            labelIds: (m.labelIds || []).slice(),
            payload: { headers: headers, mimeType: 'text/plain', body: { data: toBase64Url_(m.body || '') } }
          };
        },
        modify: function (resource, userId, msgId) {
          modifyCalls.push({ msgId: msgId, resource: resource });
          var m = messagesById[msgId];
          var cur = (m.labelIds || []).slice();
          var add = (resource && resource.addLabelIds) || [];
          var rem = (resource && resource.removeLabelIds) || [];
          for (var a = 0; a < add.length; a++) if (cur.indexOf(add[a]) === -1) cur.push(add[a]);
          cur = cur.filter(function (id) { return rem.indexOf(id) === -1; });
          m.labelIds = cur;
          return { id: msgId, labelIds: cur };
        }
      }
    }
  };
}

function withMocks_(mockEnv, fn) {
  var origSs = typeof SpreadsheetApp !== 'undefined' ? SpreadsheetApp : undefined;
  var origGm = typeof Gmail !== 'undefined' ? Gmail : undefined;
  var origUf = typeof UrlFetchApp !== 'undefined' ? UrlFetchApp : undefined;
  if (mockEnv.SpreadsheetApp) SpreadsheetApp = mockEnv.SpreadsheetApp;
  if (mockEnv.Gmail) Gmail = mockEnv.Gmail;
  if (mockEnv.UrlFetchApp) UrlFetchApp = mockEnv.UrlFetchApp;
  try {
    return fn();
  } finally {
    SpreadsheetApp = origSs;
    Gmail = origGm;
    UrlFetchApp = origUf;
  }
}

/* ==================== TESTS ==================== */

function testGmailAdvancedApiOverlapAndDedup() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  var msgs = {
    'msg-acme-1': {
      id: 'msg-acme-1', threadId: 't-acme-1', labelIds: ['INBOX', 'UNREAD'],
      from: 'Acme Corp <careers@acme.example>',
      subject: 'Application Received for 2027 Platform Engineering Internship',
      date: 'Tue, 22 Dec 2026 11:31:30 -0800 (PST)',
      body: 'Thank you for applying to Acme Corp.'
    }
  };
  var mockGmail = createMockGmailApi_(msgs, { PAGE_0: { messages: [{ id: 'msg-acme-1', threadId: 't-acme-1' }] } });

  withMocks_({
    SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; }, flush: function () {} },
    Gmail: mockGmail
  }, function () {
    var cfg = testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true });
    var r1 = runGmailIngestion({ cfg: cfg, stateSs: stateSs, now: new Date('2026-12-25T12:00:00Z') });
    assertEqual_(r1.writesVerified, 1, 'run1 verified 1 write');
    assertTrue_(r1.checkpointAdvanced, 'run1 advanced verified checkpoint');

    var r2 = runGmailIngestion({ cfg: cfg, stateSs: stateSs, now: new Date('2026-12-25T13:00:00Z') });
    assertTrue_(mockGmail._capturedListParams[1].q.indexOf('after:2026/12/18') !== -1, '7-day overlap applied');
    assertEqual_(r2.duplicatesSkipped, 1, 'run2 skips duplicate');
  });
}

function testStateSpreadsheetReconciliationPreservesData() {
  var stateSs = createMockSpreadsheet_('MOCK_STATE_SHEET_ID', {
    Queue: [['QueueId', 'ItemType'], ['Q-EXISTING', 'GMAIL_TRIAGE']],
    Processed: [], VacancyCache: [], RunLog: [],
    Config: [['Key', 'Value'], ['EXISTING_KEY', 'KEEP_ME']]
  });
  ensureStateSchema_(stateSs, testCfg_());
  assertEqual_(stateSs.getSheetByName('Queue').getRange(2, 1, 1, 1).getValue(), 'Q-EXISTING', 'Queue preserved');
  assertEqual_(getStateValue(stateSs, 'EXISTING_KEY'), 'KEEP_ME', 'Config preserved');
  assertTrue_(stateSs.getSheetNames().indexOf('PendingQueue') === -1, 'No duplicate tab');
}

function testReportingTimezoneRetainsSourceTimezone() {
  var tz = formatTimestampWithSourceTz('Tue, 22 Dec 2026 11:31:30 -0800 (PST)', 'Europe/London');
  assertEqual_(tz.utcIso, '2026-12-22T19:31:30.000Z', 'UTC ISO accurate');
  assertTrue_(tz.sourceTimezone.indexOf('-0800') !== -1, 'Source timezone retained');
}

function testDryRunDoesNotCommitProcessedOrSkipLive() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  var msgs = {
    'msg-dry-1': {
      id: 'msg-dry-1', threadId: 't-dry-1', labelIds: ['INBOX'],
      from: 'Acme Corp <careers@acme.example>',
      subject: 'Application Received for 2027 Platform Engineering Internship',
      date: 'Tue, 22 Dec 2026 11:31:30 +0000',
      body: 'Thank you for applying to Acme Corp.'
    }
  };
  var mockGmail = createMockGmailApi_(msgs, { PAGE_0: { messages: [{ id: 'msg-dry-1', threadId: 't-dry-1' }] } });

  withMocks_({
    SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; }, flush: function () {} },
    Gmail: mockGmail
  }, function () {
    var dryRes = runGmailIngestion({ cfg: testCfg_({ DRY_RUN: true }), stateSs: stateSs });
    assertEqual_(dryRes.writesApplied, 0, 'Dry-run applied 0 writes');
    assertEqual_(stateSs.getSheetByName('Processed').getLastRow(), 1, 'Processed untouched in dry-run');

    var liveRes = runGmailIngestion({ cfg: testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true }), stateSs: stateSs });
    assertEqual_(liveRes.duplicatesSkipped, 0, 'Live run did not skip dry-run message');
    assertEqual_(liveRes.writesVerified, 1, 'Live run verified write');
  });
}

function testPaginationAndBatchCapWithoutSkipping() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  var msgs = {
    'm1': { id: 'm1', threadId: 't1', labelIds: ['INBOX'], from: 'GitHub <noreply@github.com>', subject: '[GitHub] OAuth', date: 'Tue, 22 Dec 2026 10:00:00 +0000', body: '' },
    'm2': { id: 'm2', threadId: 't2', labelIds: ['INBOX'], from: 'GitHub <noreply@github.com>', subject: '[GitHub] OAuth 2', date: 'Tue, 22 Dec 2026 11:00:00 +0000', body: '' },
    'm3': { id: 'm3', threadId: 't3', labelIds: ['INBOX'], from: 'Acme Corp <careers@acme.example>', subject: 'Application Received for 2027 Platform Engineering Internship', date: 'Tue, 22 Dec 2026 12:00:00 +0000', body: 'Thank you for applying to Acme Corp.' }
  };
  var mockGmail = createMockGmailApi_(msgs, {
    PAGE_0: { messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }], nextPageToken: 'PAGE_1' },
    PAGE_1: { messages: [{ id: 'm3', threadId: 't3' }] }
  });

  withMocks_({
    SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; }, flush: function () {} },
    Gmail: mockGmail
  }, function () {
    var cfg = testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true, GMAIL_MAX_MESSAGES_PER_RUN: 2, GMAIL_PAGE_SIZE: 2 });
    var r1 = runGmailIngestion({ cfg: cfg, stateSs: stateSs, now: new Date('2026-12-25T10:00:00Z') });
    assertEqual_(r1.windowComplete, false, 'Run 1 incomplete');
    assertEqual_(r1.checkpointAdvanced, false, 'Checkpoint held');

    var r2 = runGmailIngestion({ cfg: cfg, stateSs: stateSs, now: new Date('2026-12-25T10:05:00Z') });
    assertEqual_(r2.writesVerified, 1, 'Run 2 processed remaining page');
    assertEqual_(r2.checkpointAdvanced, true, 'Checkpoint advanced after full window');
  });
}

function testSentFollowUpAndJobAlertsNotDroppedAsNoise() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  var msgs = {
    'm-noise': { id: 'm-noise', threadId: 't-n', labelIds: ['INBOX'], from: 'GitHub <noreply@github.com>', subject: '[GitHub] OAuth', date: 'Thu, 24 Dec 2026 09:00:00 +0000', body: '' },
    'm-alert': { id: 'm-alert', threadId: 't-a', labelIds: ['INBOX'], from: 'jobalerts-noreply@linkedin.com', subject: 'New jobs posted: Junior Engineer', date: 'Thu, 24 Dec 2026 10:00:00 +0000', body: 'New openings' },
    'm-sent': { id: 'm-sent', threadId: 't-s', labelIds: ['SENT'], from: 'candidate@example.com', to: 'Acme Corp <careers@acme.example>', subject: 'RE: Acme Corp 2027 Platform Engineering Internship Follow up', date: 'Thu, 24 Dec 2026 11:00:00 +0000', body: 'Following up.' }
  };
  var mockGmail = createMockGmailApi_(msgs, { PAGE_0: { messages: [{ id: 'm-noise', threadId: 't-n' }, { id: 'm-alert', threadId: 't-a' }, { id: 'm-sent', threadId: 't-s' }] } });

  withMocks_({
    SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; }, flush: function () {} },
    Gmail: mockGmail
  }, function () {
    var res = runGmailIngestion({ cfg: testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true }), stateSs: stateSs });
    assertEqual_(res.noiseDropped, 1, 'Noise dropped');
    assertEqual_(mockGmail._fullGetCounts['m-noise'] || 0, 0, 'Noise body never read');
    assertEqual_(res.jobAlertsPreserved, 1, 'Job alert preserved');
    assertEqual_(res.sentFollowUpsExamined, 1, 'Sent follow-up examined');
    assertEqual_(prodSs.getSheetByName('Board').getRange(2, 9, 1, 1).getValue(), '2026-12-24', 'Follow-up date recorded');
  });
}

function testPrivateAssessmentTokenRedactionAndFormulaInjection() {
  var raw = 'https://www.hackerrank.com/tests/abc123456789XYZ999?token=secretToken99\nAccess code: ZX99-4411';
  var red = redactSensitiveTokens(raw);
  assertTrue_(red.indexOf('secretToken99') === -1 && red.indexOf('ZX99-4411') === -1, 'Sensitive tokens redacted');
  var val = validateProposedChange({ leadId: 'JOB-001', status: 'Ready to apply' }, { outcomeNotes: '=IMPORTXML("http://x","//a")' }, getTrackerSchema('PRIMARY_BOARD', testCfg_()), testCfg_());
  assertEqual_(val.valid, false, 'Formula injection rejected');
}

function testAmbiguousEmployerMatchQueuedNotWritten() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  var msgs = {
    'm-globex': { id: 'm-globex', threadId: 't-g', labelIds: ['INBOX'], from: 'no-reply@us.greenhouse-mail.io', subject: 'Thank you for applying to Globex', date: 'Tue, 22 Dec 2026 19:50:17 +0000', body: 'Thank you for applying to Globex.' }
  };
  var mockGmail = createMockGmailApi_(msgs, { PAGE_0: { messages: [{ id: 'm-globex', threadId: 't-g' }] } });

  withMocks_({
    SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; } },
    Gmail: mockGmail
  }, function () {
    var res = runGmailIngestion({ cfg: testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true }), stateSs: stateSs });
    assertEqual_(res.writesApplied, 0, 'Ambiguous match not written');
    assertEqual_(res.queueEnqueued, 1, 'Ambiguous match queued');
  });
}

function testProtectedTerminalStatusGuardrail() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  var cfg = testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true });
  withMocks_({ SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; }, flush: function () {} } }, function () {
    ensureStateSchema_(stateSs, cfg);
    var res = applyOrLogTrackerPatch({ runId: 'T', trackerKey: 'PRIMARY_BOARD', leadId: 'JOB-004', sourceId: 'm', patch: { status: 'Applied' }, stateSs: stateSs, cfg: cfg });
    assertEqual_(res.ok, false, 'Protected Withdrawn preserved');
  });
}

function testConcurrentEditAbortsWrite() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  var cfg = testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true });
  withMocks_({ SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; }, flush: function () {} } }, function () {
    ensureStateSchema_(stateSs, cfg);
    var row = readTrackerBoardIndex('PRIMARY_BOARD', cfg)[0];
    prodSs.getSheetByName('Board').getRange(2, 6, 1, 1).setValue('Manual concurrent edit');
    var res = applyOrLogTrackerPatch({ runId: 'T', trackerKey: 'PRIMARY_BOARD', leadId: row.leadId, sourceId: 'm', expectedRowHash: row.rowHash, patch: { status: 'Applied' }, stateSs: stateSs, cfg: cfg });
    assertEqual_(res.action, 'CONFLICT_ABORT', 'Concurrent edit aborted');
  });
}

function testPostWriteVerificationFailureBlocksCheckpoint() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  prodSs.getSheetByName('Board').setWriteInterceptor(function (r, c, v) { return c === 5 ? 'CORRUPT' : v; });
  var msgs = { 'm-fail': { id: 'm-fail', threadId: 't-f', labelIds: ['INBOX'], from: 'Acme Corp <careers@acme.example>', subject: 'Application Received for 2027 Platform Engineering Internship', date: 'Tue, 22 Dec 2026 11:31:30 +0000', body: 'Thank you for applying to Acme Corp.' } };
  withMocks_({
    SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; }, flush: function () {} },
    Gmail: createMockGmailApi_(msgs, { PAGE_0: { messages: [{ id: 'm-fail', threadId: 't-f' }] } })
  }, function () {
    var res = runGmailIngestion({ cfg: testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true }), stateSs: stateSs });
    assertEqual_(res.checkpointAdvanced, false, 'Checkpoint held on verification failure');
  });
}

function testPrivateSheetsProposalHandoffEndToEnd() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  var cfg = testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true, AI_MODE: 'AGENT_QUEUE', GEMINI_ENABLED: false });
  withMocks_({ SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; }, flush: function () {} } }, function () {
    ensureStateSchema_(stateSs, cfg);
    var row = readTrackerBoardIndex('PRIMARY_BOARD', cfg)[0];
    recordProcessedMessage(stateSs, { messageId: 'm-sh', threadId: 't-sh', messageDateUtc: '2026-12-22T19:31:30Z', sourceTimezone: '+0000', status: 'INGESTED_QUEUED', outcome: 'TRIAGE', trackerKey: 'PRIMARY_BOARD', leadId: 'JOB-001' }, cfg);
    var enq = enqueuePendingItem(stateSs, { itemType: 'GMAIL_TRIAGE', trackerKey: 'PRIMARY_BOARD', sourceId: 'm-sh', sanitizedContext: { messageId: 'm-sh', candidateLeads: [{ leadId: 'JOB-001', rowHash: row.rowHash }] } });
    var q = stateSs.getSheetByName('Queue');
    q.getRange(2, 6, 1, 1).setValue('PROPOSAL_SUBMITTED');
    q.getRange(2, 9, 1, 2).setValues([['agent', '2026-12-25T14:15:00Z']]);
    q.getRange(2, 12, 1, 2).setValues([[JSON.stringify({ action: 'PROPOSE_UPDATE', leadId: 'JOB-001', patch: { status: 'Applied' } }), JSON.stringify({ sourceId: 'm-sh', evidenceSummary: 'Receipt verified' })]]);
    var res = processPendingQueue({ cfg: cfg, stateSs: stateSs });
    assertEqual_(res.writesVerified, 1, 'Verified live write via private Sheets handoff');
    assertEqual_(getQueueItemById(stateSs, enq.queueId).status, 'VERIFIED_DONE', 'Queue VERIFIED_DONE');
    assertEqual_(stateSs.getSheetByName('Processed').getRange(2, 5, 1, 1).getValue(), 'VERIFIED_COMPLETE', 'Processed upgraded');
  });
}

function testApprovalGatedCareersLabels() {
  var stateSs = createMockStateSheet_();
  var msgs = { 'm-l': { id: 'm-l', threadId: 't-l', labelIds: ['INBOX', 'UNREAD', 'Label_21'] } };
  var mockGmail = createMockGmailApi_(msgs, { PAGE_0: { messages: [] } });
  withMocks_({ SpreadsheetApp: { openById: function () { return stateSs; } }, Gmail: mockGmail }, function () {
    ensureStateSchema_(stateSs, testCfg_());
    var resolved = resolveCareersLabels(testCfg_());
    assertEqual_(resolved.missing.length, 0, 'All 7 labels resolved');
    var plan = planCareersLabelUpdate({ messageId: 'm-l', labelIds: msgs['m-l'].labelIds }, { careersSublabels: ['Careers/02 Assessments and interviews'] }, resolved);
    var gated = applyCareersLabelUpdate('m-l', plan, { cfg: testCfg_({ DRY_RUN: false, ALLOW_GMAIL_LABEL_WRITES: false }), stateSs: stateSs });
    assertEqual_(gated.applied, false, 'Blocked by default');
    var live = applyCareersLabelUpdate('m-l', plan, { cfg: testCfg_({ DRY_RUN: false, ALLOW_GMAIL_LABEL_WRITES: true }), stateSs: stateSs, priorLabelIds: ['INBOX', 'UNREAD', 'Label_21'] });
    assertTrue_(live.ok && live.verified, 'Applied and verified when approved');
  });
}

function testVacancyMonitoringCacheAndDiscoveryBoundary() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  var n = 0;
  withMocks_({
    SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; } },
    UrlFetchApp: {
      fetch: function () {
        n++;
        if (n === 1) return { getResponseCode: function () { return 200; }, getHeaders: function () { return { ETag: '"v1"' }; }, getContentText: function () { return '<html>Apply now 2027</html>'; } };
        if (n === 2) return { getResponseCode: function () { return 304; }, getHeaders: function () { return { ETag: '"v1"' }; }, getContentText: function () { return ''; } };
        return { getResponseCode: function () { return 200; }, getHeaders: function () { return { ETag: '"v2"' }; }, getContentText: function () { return '<html>Applications are closed</html>'; } };
      }
    }
  }, function () {
    var cfg = testCfg_({ DRY_RUN: false, VACANCY_STALE_HOURS: 0 });
    runVacancyMonitoring({ cfg: cfg, stateSs: stateSs, now: new Date('2026-12-25T10:00:00Z') });
    var r2 = runVacancyMonitoring({ cfg: cfg, stateSs: stateSs, now: new Date('2026-12-26T10:00:00Z') });
    assertEqual_(r2.vacancyCacheHits, 1, '304 cache hit');
    var r3 = runVacancyMonitoring({ cfg: cfg, stateSs: stateSs, now: new Date('2026-12-27T10:00:00Z') });
    assertEqual_(r3.queueEnqueued, 1, 'Material change queued');
  });
}

function testAiNeverCalledWhenQueueEmptyOrAntigravityMode() {
  var stateSs = createMockStateSheet_();
  withMocks_({ SpreadsheetApp: { openById: function () { return stateSs; } }, UrlFetchApp: { fetch: function () { throw new Error('Must not call'); } } }, function () {
    var r = processPendingQueue({ cfg: testCfg_({ AI_MODE: 'GEMINI_API', GEMINI_ENABLED: true, GEMINI_API_KEY: 'k' }), stateSs: stateSs });
    assertEqual_(r.aiRequests, 0, '0 AI calls when empty');
    enqueuePendingItem(stateSs, { itemType: 'GMAIL_TRIAGE', trackerKey: 'PRIMARY_BOARD', sourceId: 'm-ag', sanitizedContext: {} });
    assertEqual_(processPendingQueue({ cfg: testCfg_({ AI_MODE: 'AGENT_QUEUE' }), stateSs: stateSs }).aiRequests, 0, '0 AI calls in AGENT_QUEUE');
    assertEqual_(processPendingQueue({ cfg: testCfg_({ AI_MODE: 'ANTIGRAVITY_QUEUE' }), stateSs: stateSs }).aiRequests, 0, '0 AI calls in legacy ANTIGRAVITY_QUEUE alias');
  });
}

function testAiProposalValidatedAndBudgetCapped() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  var calls = 0;
  withMocks_({
    SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; } },
    UrlFetchApp: {
      fetch: function () {
        calls++;
        return {
          getResponseCode: function () { return 200; },
          getContentText: function () {
            return JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify({ action: 'PROPOSE_UPDATE', leadId: 'JOB-004', confidence: 'HIGH', reasoning: 'x', patch: { status: 'Applied' } }) }] } }],
              usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 }
            });
          }
        };
      }
    }
  }, function () {
    var cfg = testCfg_({ DRY_RUN: true, AI_MODE: 'GEMINI_API', GEMINI_ENABLED: true, GEMINI_API_KEY: 'k', MAX_AI_REQUESTS_PER_RUN: 1 });
    ensureStateSchema_(stateSs, cfg);
    enqueuePendingItem(stateSs, { itemType: 'GMAIL_TRIAGE', trackerKey: 'PRIMARY_BOARD', sourceId: 'm1', sanitizedContext: {} });
    enqueuePendingItem(stateSs, { itemType: 'GMAIL_TRIAGE', trackerKey: 'PRIMARY_BOARD', sourceId: 'm2', sanitizedContext: {} });
    var res = processPendingQueue({ cfg: cfg, stateSs: stateSs });
    assertEqual_(calls, 1, 'Request cap enforced');
    assertEqual_(res.errors, 1, 'Invalid proposal rejected');
  });
}

function testTriggerInstallBlockedByDefault() {
  assertEqual_(installTriggers().installed, false, 'Triggers blocked by default');
}

function testDecodeByteArrayAndBase64UrlPayloads() {
  var bytes = Utilities.newBlob('Hello Acme').getBytes();
  assertEqual_(decodeBase64Url_(bytes), 'Hello Acme', 'Byte array decoded');
  assertEqual_(decodeBase64Url_(Utilities.base64EncodeWebSafe(bytes)), 'Hello Acme', 'Base64url decoded');
}

function testHistoricalEvidenceDedupPreventsDuplicateNotes() {
  var row = {
    leadId: 'JOB-001', employer: 'Acme Corp', status: 'Applied', appliedOn: '21 Dec 2026',
    receiptContact: 'Receipt', receiptLinks: [],
    outcomeNotes: 'Application receipt received 21 December 2026 at 00:44 GMT.'
  };
  var dup = isEventAlreadyRecordedInRow_(row, { messageId: 'm-1', threadId: 't-1', subject: 'Thank you for applying' }, { eventType: 'APPLICATION_RECEIPT', proposedStatus: 'Applied' }, formatTimestampWithSourceTz('Mon, 21 Dec 2026 00:44:56 +0000', 'UTC'));
  assertTrue_(dup.alreadyRecorded, 'Already recorded event skipped');
}

function testExplicitRejectionEvidenceRequired() {
  var vague = classifyEmailDeterministic({ from: 'hr@acme.example', subject: 'Update', snippet: 'Unfortunately high volume, still reviewing.', category: 'RECRUITMENT', isSent: false });
  assertEqual_(vague.proposedStatus, null, 'Vague wording not auto-rejected');
  var explicit = classifyEmailDeterministic({ from: 'hr@acme.example', subject: 'Update', snippet: 'We regret to inform you that we will not be progressing your application.', category: 'RECRUITMENT', isSent: false });
  assertEqual_(explicit.proposedStatus, 'Rejected', 'Explicit rejection allowed');
}

function testDryRunOmitsNoiseFromPreviewAndRetainsCount() {
  var stateSs = createMockStateSheet_();
  var prodSs = createMockTrackerSheet_();
  var msgs = { 'm-n': { id: 'm-n', threadId: 't1', labelIds: ['INBOX'], from: 'GitHub <noreply@github.com>', subject: '[GitHub] OAuth', date: 'Thu, 24 Dec 2026 09:00:00 +0000', body: '' } };
  withMocks_({ SpreadsheetApp: { openById: function (id) { return id === stateSs.getId() ? stateSs : prodSs; } }, Gmail: createMockGmailApi_(msgs, { PAGE_0: { messages: [{ id: 'm-n', threadId: 't1' }] } }) }, function () {
    var res = runGmailIngestion({ cfg: testCfg_({ DRY_RUN: true }), stateSs: stateSs });
    assertEqual_(res.noiseDropped, 1, 'Count retained');
    assertEqual_(res.dryRunPreview.length, 0, 'Noise omitted from preview');
  });
}

function testUnresolvedQueueStatusesBlockVerifiedCheckpoint() {
  var statuses = ['PENDING', 'IN_PROGRESS', 'RETRY', 'PROPOSAL_SUBMITTED', 'CONFLICT', 'NEEDS_REVIEW', 'DEAD_LETTER'];
  var cfg = testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true });
  for (var i = 0; i < statuses.length; i++) {
    var ss = createMockStateSheet_();
    ensureStateSchema_(ss, cfg);
    setStateValue(ss, GMAIL_INGESTION_CHECKPOINT_KEY, '2026-12-25T14:20:00.000Z', 'Ingested');
    var enq = enqueuePendingItem(ss, { itemType: 'JOB_ALERT_REVIEW', trackerKey: 'PRIMARY_BOARD', sourceId: 'm-' + i, sanitizedContext: { eventDateUtc: '2026-12-23T01:00:00.000Z' } });
    var item = getQueueItemById(ss, enq.queueId);
    ss.getSheetByName('Queue').getRange(item.rowNumber, 6, 1, 1).setValue(statuses[i]);
    if (statuses[i] === 'RETRY') ss.getSheetByName('Queue').getRange(item.rowNumber, 8, 1, 1).setValue('2099-01-01T00:00:00.000Z');
    assertEqual_(reconcileGmailVerifiedCheckpoint(ss, cfg).advanced, false, statuses[i] + ' blocks verified checkpoint');
  }
}

function testPrematureVerifiedCheckpointRepairedWithoutDeletingData() {
  var ss = createMockStateSheet_();
  var cfg = testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true });
  ensureStateSchema_(ss, cfg);
  setStateValue(ss, GMAIL_INGESTION_CHECKPOINT_KEY, '2026-12-25T14:20:00.000Z', 'Ingested');
  setStateValue(ss, GMAIL_VERIFIED_CHECKPOINT_KEY, '2026-12-25T14:20:00.000Z', 'Premature');
  enqueuePendingItem(ss, { itemType: 'JOB_ALERT_REVIEW', trackerKey: 'PRIMARY_BOARD', sourceId: 'm-1', sanitizedContext: { eventDateUtc: '2026-12-23T01:00:00.000Z' } });
  var rep = repairGmailVerifiedCheckpoint({ cfg: cfg, stateSs: ss });
  assertEqual_(rep.repaired, true, 'Repaired');
  assertEqual_(ss.getSheetByName('Queue').getLastRow(), 2, 'Queue preserved');
}

function testVerifiedCheckpointAdvancesAfterAllGmailItemsResolved() {
  var ss = createMockStateSheet_();
  var cfg = testCfg_({ DRY_RUN: false, ALLOW_LIVE_WRITES: true, AI_MODE: 'AGENT_QUEUE', GEMINI_ENABLED: false });
  ensureStateSchema_(ss, cfg);
  setStateValue(ss, GMAIL_INGESTION_CHECKPOINT_KEY, '2026-12-25T14:20:00.000Z', 'Ingested');
  enqueuePendingItem(ss, { itemType: 'JOB_ALERT_REVIEW', trackerKey: 'PRIMARY_BOARD', sourceId: 'm-1', sanitizedContext: { eventDateUtc: '2026-12-23T01:00:00.000Z' } });
  enqueuePendingItem(ss, { itemType: 'VACANCY_CHANGE', trackerKey: 'PRIMARY_BOARD', sourceId: 'JOB-001:x', sanitizedContext: {} });
  var q = ss.getSheetByName('Queue');
  q.getRange(2, 6, 1, 1).setValue('PROPOSAL_SUBMITTED');
  q.getRange(2, 12, 1, 2).setValues([[JSON.stringify({ action: 'IGNORE', reasoning: 'Not relevant' }), JSON.stringify({ sourceId: 'm-1', evidenceSummary: 'Reviewed' })]]);
  var res = processPendingQueue({ cfg: cfg, stateSs: ss });
  assertEqual_(res.checkpointAdvanced, true, 'Verified checkpoint advanced despite pending VACANCY_CHANGE');
}
