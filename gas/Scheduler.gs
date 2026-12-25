/**
 * Scheduler.gs — Locking, pipeline orchestration, Antigravity handoff entrypoints,
 * and approval-gated triggers.
 *
 * Trigger safety:
 * - Triggers are NEVER deployed automatically.
 * - installTriggers() refuses to run unless ScriptProperties ALLOW_TRIGGER_INSTALL='true'.
 * - All scheduled entrypoints acquire a ScriptLock to prevent concurrent overlapping runs.
 */

function withScriptLock_(jobName, fn, cfg) {
  var config = cfg || getConfig();
  var lock = LockService.getScriptLock();
  var acquired = lock.tryLock(config.LOCK_TIMEOUT_MS);
  if (!acquired) {
    return {
      ok: false,
      jobName: jobName,
      skipped: true,
      reason: 'LOCK_BUSY'
    };
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/**
 * Entrypoint 1: Run incremental Gmail pipeline (DRY_RUN=true by default).
 * @param {Object=} options
 * @return {Object}
 */
function runGmailPipeline(options) {
  var cfg = (options && options.cfg) || getConfig();
  return withScriptLock_('runGmailPipeline', function () {
    var res = runGmailIngestion(options || { cfg: cfg });
    if (typeof Logger !== 'undefined' && Logger.log) {
      Logger.log(redactSensitiveTokens(JSON.stringify(res, null, 2)));
    }
    return res;
  }, cfg);
}

/**
 * Entrypoint 2: Process Queue items (Antigravity handoff by default; optional Gemini).
 * @param {Object=} options
 * @return {Object}
 */
function runQueueProcessor(options) {
  var cfg = (options && options.cfg) || getConfig();
  return withScriptLock_('runQueueProcessor', function () {
    var res = processPendingQueue(options || { cfg: cfg });
    if (typeof Logger !== 'undefined' && Logger.log) {
      Logger.log(redactSensitiveTokens(JSON.stringify(res, null, 2)));
    }
    return res;
  }, cfg);
}

/**
 * Entrypoint 3: Monitor official vacancy URLs from Research tabs (monitoring/caching/dedup only).
 * @param {Object=} options
 * @return {Object}
 */
function runVacancyMonitor(options) {
  var cfg = (options && options.cfg) || getConfig();
  return withScriptLock_('runVacancyMonitor', function () {
    return runVacancyMonitoring(options || { cfg: cfg });
  }, cfg);
}

/**
 * Entrypoint 4: Full deterministic cycle (Gmail -> Queue -> Vacancies).
 * @param {Object=} options
 * @return {Object}
 */
function runFullCycle(options) {
  var opts = options || {};
  var cfg = opts.cfg || getConfig();
  return withScriptLock_('runFullCycle', function () {
    var stateSs = opts.stateSs || openStateSpreadsheet(cfg);
    var runId = opts.runId || ('CYCLE-' + Date.now());
    var gmailRes = runGmailIngestion({ runId: runId + '-G', cfg: cfg, stateSs: stateSs, now: opts.now });
    var queueRes = processPendingQueue({ runId: runId + '-Q', cfg: cfg, stateSs: stateSs, now: opts.now });
    var vacRes = runVacancyMonitoring({ runId: runId + '-V', cfg: cfg, stateSs: stateSs, now: opts.now });
    return {
      ok: true,
      runId: runId,
      mode: cfg.DRY_RUN ? 'DRY_RUN' : 'LIVE',
      gmail: gmailRes,
      queue: queueRes,
      vacancies: vacRes
    };
  }, cfg);
}

/**
 * Reconciles the existing Recruitment Automation State spreadsheet tabs and Dashboard
 * without deleting existing data or running pipelines.
 * @return {{ok: boolean, spreadsheetId: string}}
 */
function initializeAutomationState() {
  var cfg = getConfig();
  var ss = openStateSpreadsheet(cfg);
  var res = { ok: true, spreadsheetId: ss.getId(), sheets: ss.getSheets ? ss.getSheets().map(function (s) { return s.getName(); }) : [] };
  if (typeof Logger !== 'undefined' && Logger.log) {
    Logger.log(JSON.stringify(res, null, 2));
  }
  return res;
}

/**
 * Checks and repairs GMAIL_VERIFIED_CHECKPOINT_ISO using verified processing history
 * without deleting existing queue items, processed IDs, or audit records.
 * @param {Object=} options
 * @return {Object}
 */
function repairGmailVerifiedCheckpoint(options) {
  var opts = options || {};
  var cfg = opts.cfg || getConfig();
  return withScriptLock_('repairGmailVerifiedCheckpoint', function () {
    var stateSs = opts.stateSs || openStateSpreadsheet(cfg);
    ensureStateSchema_(stateSs, cfg);
    var res = reconcileGmailVerifiedCheckpoint(stateSs, cfg, { runId: opts.runId || ('REPAIR-' + Date.now()) });
    if (typeof Logger !== 'undefined' && Logger.log) {
      Logger.log(JSON.stringify(res, null, 2));
    }
    return res;
  }, cfg);
}

/**
 * Installs time-driven triggers ONLY after explicit user approval (ALLOW_TRIGGER_INSTALL=true).
 * @param {Object=} overrides
 * @return {{installed: boolean, reason: string, triggerCount: number}}
 */
function installTriggers(overrides) {
  var cfg = getConfig(overrides);
  if (!cfg.ALLOW_TRIGGER_INSTALL) {
    return {
      installed: false,
      reason: 'BLOCKED: Set ScriptProperty ALLOW_TRIGGER_INSTALL=true after approving dry-run results.',
      triggerCount: 0
    };
  }

  removeAllTriggers();

  ScriptApp.newTrigger('runGmailPipeline').timeBased().everyHours(4).create();
  ScriptApp.newTrigger('runQueueProcessor').timeBased().everyHours(4).create();
  ScriptApp.newTrigger('runVacancyMonitor').timeBased().everyDays(1).atHour(8).create();

  return {
    installed: true,
    reason: 'Triggers installed (Gmail every 4h, Queue every 4h, Vacancies daily 08:00 Europe/London)',
    triggerCount: 3
  };
}

/**
 * Removes all project triggers installed by this automation.
 * @return {{removed: number}}
 */
function removeAllTriggers() {
  var triggers = ScriptApp.getProjectTriggers();
  var managed = {
    runGmailPipeline: true,
    runQueueProcessor: true,
    runVacancyMonitor: true,
    runFullCycle: true
  };
  var removed = 0;
  for (var i = 0; i < triggers.length; i++) {
    if (managed[triggers[i].getHandlerFunction()]) {
      ScriptApp.deleteTrigger(triggers[i]);
      removed++;
    }
  }
  return { removed: removed };
}
