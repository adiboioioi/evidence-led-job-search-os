/**
 * Config.gs — Generic tracker settings, search configuration, limits, and safety guardrails.
 *
 * Open-source configuration:
 * - Set STATE_SPREADSHEET_ID and TRACKER_SPREADSHEET_ID in Apps Script Script Properties.
 * - Never hardcode personal spreadsheet IDs, emails, or API keys in source control.
 * - All safety gates default to locked (DRY_RUN=true, ALLOW_LIVE_WRITES=false,
 *   ALLOW_TRIGGER_INSTALL=false, ALLOW_GMAIL_LABEL_WRITES=false, GEMINI_ENABLED=false).
 */

var DEFAULT_CONFIG = Object.freeze({
  // Execution safety gates
  DRY_RUN: true,
  ALLOW_LIVE_WRITES: false,
  ALLOW_TRIGGER_INSTALL: false,
  ALLOW_GMAIL_LABEL_WRITES: false,

  // Reporting timezone (override via ScriptProperties REPORTING_TIMEZONE; source timezones retained)
  REPORTING_TIMEZONE: 'UTC',

  // AI orchestration mode: 'AGENT_QUEUE' (alias 'ANTIGRAVITY_QUEUE') | 'GEMINI_API' | 'DISABLED'
  AI_MODE: 'AGENT_QUEUE',
  GEMINI_ENABLED: false,
  GEMINI_MODEL: 'gemini-2.5-flash',
  GEMINI_ENDPOINT_BASE: 'https://generativelanguage.googleapis.com/v1beta/models',

  // Separate Automation State spreadsheet ID (set via ScriptProperties: STATE_SPREADSHEET_ID)
  STATE_SPREADSHEET_ID: '',
  STATE_TABS: Object.freeze({
    CONFIG: 'Config',
    PROCESSED: 'Processed',
    QUEUE: 'Queue',
    VACANCY_CACHE: 'VacancyCache',
    RUN_LOG: 'RunLog',
    DASHBOARD: 'Dashboard'
  }),

  // Gmail incremental retrieval & pagination settings (Advanced Gmail API v1)
  GMAIL_OVERLAP_DAYS: 7,
  GMAIL_INITIAL_LOOKBACK_DAYS: 7,
  GMAIL_PAGE_SIZE: 50,
  GMAIL_MAX_PAGES_PER_RUN: 5,
  GMAIL_MAX_MESSAGES_PER_RUN: 60,
  GMAIL_MAX_SNIPPET_CHARS: 900,
  GMAIL_QUERY_TERMS: [
    'application',
    'applied',
    'interview',
    'assessment',
    'internship',
    'graduate',
    'careers',
    'recruiting',
    'talent',
    'offer',
    'follow-up',
    '"follow up"',
    'vacancy',
    'workday',
    'greenhouse',
    'lever',
    'hirevue',
    'hackerrank',
    'shl',
    'icims',
    'smartrecruiters',
    'ashbyhq'
  ],

  // Existing Gmail Careers label hierarchy (customize to match your mailbox; never auto-created)
  CAREERS_LABELS: Object.freeze({
    ROOT: 'Careers',
    ACTION_REQUIRED: 'Careers/01 Action required',
    ASSESSMENTS_AND_INTERVIEWS: 'Careers/02 Assessments and interviews',
    APPLICATIONS_AND_UPDATES: 'Careers/03 Applications and updates',
    OUTCOMES: 'Careers/04 Outcomes',
    CLOSED_POSTINGS: 'Careers/05 Closed postings',
    JOB_ALERTS: 'Careers/06 Job alerts'
  }),

  // Queue & retry limits
  QUEUE_BATCH_SIZE: 10,
  QUEUE_MAX_ATTEMPTS: 3,
  QUEUE_BASE_BACKOFF_MINUTES: 30,

  // Vacancy monitor limits
  VACANCY_MAX_URLS_PER_RUN: 15,
  VACANCY_STALE_HOURS: 24,
  MAX_URL_FETCH_PER_RUN: 20,

  // AI resource budgets (enforced strictly when GEMINI_ENABLED = true)
  MAX_AI_REQUESTS_PER_RUN: 5,
  MAX_AI_TOKENS_PER_RUN: 12000,
  MAX_AI_INPUT_CHARS: 2400,

  // Locking
  LOCK_TIMEOUT_MS: 20000,

  // Metadata noise filters (strictly non-recruitment noise; job alerts are preserved separately)
  NOISE_SENDER_PATTERNS: [
    /noreply@github\.com/i,
    /updates-noreply@linkedin\.com/i,
    /messages-noreply@linkedin\.com/i,
    /noreply-accounts@google\.com/i,
    /no-reply@accounts\.google\.com/i,
    /newsletter@/i,
    /marketing@/i,
    /promo@/i
  ],
  NOISE_SUBJECT_PATTERNS: [
    /\[github\]/i,
    /recently posted/i,
    /security alert/i,
    /you shared some google account data/i,
    /weekly digest/i,
    /newsletter/i
  ],

  // Job alert patterns (preserved as JOB_ALERT, never dropped as noise, never auto-added to Board)
  JOB_ALERT_SENDER_PATTERNS: [
    /jobalerts-noreply@linkedin\.com/i,
    /jobnotification/i,
    /job.?alert/i,
    /careers.?alert/i
  ],
  JOB_ALERT_SUBJECT_PATTERNS: [
    /new\s+jobs?\s+posted/i,
    /recommended\s+jobs?\s+for\s+you/i,
    /jobs?\s+you\s+may\s+be\s+interested\s+in/i,
    /job\s+alert/i,
    /vacancy\s+alert/i
  ],

  // High-confidence recruitment sender/subject signals
  RECRUITMENT_SENDER_PATTERNS: [
    /greenhouse-mail\.io/i,
    /myworkday\.com/i,
    /lever\.co/i,
    /ashbyhq\.com/i,
    /icims\.com/i,
    /smartrecruiters\.com/i,
    /taleo\.net/i,
    /tal\.net/i,
    /hirevue\.com/i,
    /hackerrank\.com/i,
    /shl\.com/i,
    /applytojob\.com/i,
    /workablemail\.com/i,
    /recruiting|careers|talent|early.?careers|campus|graduate|hr@/i
  ],
  RECRUITMENT_SUBJECT_PATTERNS: [
    /application\s+(received|submitted|confirmation|update|status|withdrawn)/i,
    /thank you for applying/i,
    /interview\s+(invitation|reminder|scheduled|confirmation|reschedule)/i,
    /online\s+assessment|coding\s+test|job\s+insight\s+assessment|hirevue/i,
    /summer\s+intern|internship|graduate\s+programme|graduate\s+role/i,
    /unfortunately|not\s+moving\s+forward|regret\s+to\s+inform/i,
    /offer\s+of\s+employment|congratulations.*offer/i,
    /clarification\s+on\s+eligibility|follow[\s\-]?up|application\s+status/i,
    /vacancy\s+closed|position\s+closed|no\s+longer\s+accepting/i
  ],

  // Safety guardrails
  PROTECTED_TERMINAL_STATUSES: Object.freeze([
    'Withdrawn',
    'Offer',
    'Rejected'
  ]),

  // Default tracker schema matching templates/board-template.csv and templates/research-template.csv
  // Set TRACKER_SPREADSHEET_ID in Script Properties.
  TRACKERS: Object.freeze({
    PRIMARY_BOARD: Object.freeze({
      key: 'PRIMARY_BOARD',
      name: 'Primary Application Board',
      discoverySkill: 'evidence-led-job-search',
      spreadsheetId: '',
      boardSheet: 'Board',
      boardHeaderRow: 1,
      boardDataStartRow: 2,
      boardLastCol: 14, // A:N
      boardColumns: Object.freeze({
        leadId: 1,
        priority: 2,
        employer: 3,
        role: 4,
        status: 5,
        nextAction: 6,
        reviewOn: 7,
        appliedOn: 8,
        followUpOn: 9,
        resumeVersion: 10,
        receiptContact: 11,
        outcomeNotes: 12,
        market: 13,
        applicationPortal: 14
      }),
      researchSheet: 'Research',
      researchHeaderRow: 1,
      researchDataStartRow: 2,
      researchLastCol: 20, // A:T
      researchColumns: Object.freeze({
        leadId: 1,
        decision: 2,
        checkedOn: 15,
        sourceCredibility: 16,
        applicationReference: 17,
        officialSource: 18,
        supportingSources: 19,
        market: 20
      }),
      allowedStatuses: Object.freeze([
        'Watchlist',
        'Study',
        'Eligibility check',
        'Ready to apply',
        'Applied',
        'Interview / active lead',
        'Offer',
        'Rejected',
        'Withdrawn',
        'Ghost/stale posting'
      ]),
      writableBoardFields: Object.freeze([
        'status',
        'nextAction',
        'reviewOn',
        'appliedOn',
        'followUpOn',
        'receiptContact',
        'outcomeNotes'
      ])
    })
  })
});

/**
 * Loads runtime configuration by merging DEFAULT_CONFIG with ScriptProperties overrides.
 *
 * @param {Object=} overrides Optional in-memory overrides (used in tests).
 * @return {Object} Effective configuration object.
 */
function getConfig(overrides) {
  var props = {};
  if (typeof PropertiesService !== 'undefined' && PropertiesService.getScriptProperties) {
    props = PropertiesService.getScriptProperties().getProperties() || {};
  }

  var cfg = {};
  var keys = Object.keys(DEFAULT_CONFIG);
  for (var i = 0; i < keys.length; i++) {
    cfg[keys[i]] = DEFAULT_CONFIG[keys[i]];
  }

  // Clone PRIMARY_BOARD tracker so TRACKER_SPREADSHEET_ID can be injected from ScriptProperties
  var primary = {};
  var pKeys = Object.keys(DEFAULT_CONFIG.TRACKERS.PRIMARY_BOARD);
  for (var p = 0; p < pKeys.length; p++) {
    primary[pKeys[p]] = DEFAULT_CONFIG.TRACKERS.PRIMARY_BOARD[pKeys[p]];
  }
  if (props.TRACKER_SPREADSHEET_ID) {
    primary.spreadsheetId = String(props.TRACKER_SPREADSHEET_ID).trim();
  }
  cfg.TRACKERS = { PRIMARY_BOARD: primary };

  if (props.STATE_SPREADSHEET_ID) cfg.STATE_SPREADSHEET_ID = String(props.STATE_SPREADSHEET_ID).trim();
  if (props.REPORTING_TIMEZONE) cfg.REPORTING_TIMEZONE = String(props.REPORTING_TIMEZONE).trim();
  if (props.DRY_RUN !== undefined) cfg.DRY_RUN = parseBooleanProp_(props.DRY_RUN, true);
  if (props.ALLOW_LIVE_WRITES !== undefined) cfg.ALLOW_LIVE_WRITES = parseBooleanProp_(props.ALLOW_LIVE_WRITES, false);
  if (props.ALLOW_TRIGGER_INSTALL !== undefined) cfg.ALLOW_TRIGGER_INSTALL = parseBooleanProp_(props.ALLOW_TRIGGER_INSTALL, false);
  if (props.ALLOW_GMAIL_LABEL_WRITES !== undefined) cfg.ALLOW_GMAIL_LABEL_WRITES = parseBooleanProp_(props.ALLOW_GMAIL_LABEL_WRITES, false);
  if (props.AI_MODE) cfg.AI_MODE = String(props.AI_MODE).trim();
  if (props.GEMINI_ENABLED !== undefined) cfg.GEMINI_ENABLED = parseBooleanProp_(props.GEMINI_ENABLED, false);
  if (props.GEMINI_MODEL) cfg.GEMINI_MODEL = String(props.GEMINI_MODEL).trim();
  if (props.GEMINI_API_KEY) cfg.GEMINI_API_KEY = String(props.GEMINI_API_KEY).trim();

  var intKeys = [
    'GMAIL_OVERLAP_DAYS',
    'GMAIL_INITIAL_LOOKBACK_DAYS',
    'GMAIL_PAGE_SIZE',
    'GMAIL_MAX_PAGES_PER_RUN',
    'GMAIL_MAX_MESSAGES_PER_RUN',
    'GMAIL_MAX_SNIPPET_CHARS',
    'QUEUE_BATCH_SIZE',
    'QUEUE_MAX_ATTEMPTS',
    'QUEUE_BASE_BACKOFF_MINUTES',
    'VACANCY_MAX_URLS_PER_RUN',
    'VACANCY_STALE_HOURS',
    'MAX_URL_FETCH_PER_RUN',
    'MAX_AI_REQUESTS_PER_RUN',
    'MAX_AI_TOKENS_PER_RUN',
    'MAX_AI_INPUT_CHARS'
  ];
  for (var j = 0; j < intKeys.length; j++) {
    var k = intKeys[j];
    if (props[k] !== undefined && props[k] !== '') {
      var parsed = parseInt(props[k], 10);
      if (!isNaN(parsed) && parsed >= 0) {
        cfg[k] = parsed;
      }
    }
  }

  if (cfg.DRY_RUN) {
    cfg.ALLOW_LIVE_WRITES = false;
    cfg.ALLOW_GMAIL_LABEL_WRITES = false;
  }

  if (overrides && typeof overrides === 'object') {
    var oKeys = Object.keys(overrides);
    for (var m = 0; m < oKeys.length; m++) {
      if (oKeys[m] === 'TRACKER_SPREADSHEET_ID') {
        cfg.TRACKERS.PRIMARY_BOARD.spreadsheetId = String(overrides[oKeys[m]]);
      } else {
        cfg[oKeys[m]] = overrides[oKeys[m]];
      }
    }
    if (cfg.DRY_RUN) {
      cfg.ALLOW_LIVE_WRITES = false;
      cfg.ALLOW_GMAIL_LABEL_WRITES = false;
    }
  }

  return cfg;
}

function parseBooleanProp_(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined || value === '') return fallback;
  var norm = String(value).trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  return fallback;
}

function getTrackerSchema(trackerKey, cfg) {
  var config = cfg || getConfig();
  var key = trackerKey || 'PRIMARY_BOARD';
  var schema = config.TRACKERS[key];
  if (!schema) {
    throw new Error('Unknown trackerKey: ' + key);
  }
  return schema;
}

function computeSha256Hex(text) {
  var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text || ''));
  var hex = [];
  for (var i = 0; i < raw.length; i++) {
    var b = raw[i];
    if (b < 0) b += 256;
    var s = b.toString(16);
    hex.push(s.length === 1 ? '0' + s : s);
  }
  return hex.join('');
}

function formatIsoDateUtc(date) {
  var d = date instanceof Date ? date : new Date(date);
  var y = d.getUTCFullYear();
  var m = ('0' + (d.getUTCMonth() + 1)).slice(-2);
  var day = ('0' + d.getUTCDate()).slice(-2);
  return y + '-' + m + '-' + day;
}

function formatGmailSearchDate(date) {
  return formatIsoDateUtc(date).replace(/-/g, '/');
}

function formatTimestampWithSourceTz(rawDateHeader, reportingTz) {
  var tz = reportingTz || DEFAULT_CONFIG.REPORTING_TIMEZONE;
  var sourceRaw = rawDateHeader instanceof Date ? rawDateHeader.toISOString() : String(rawDateHeader || '').trim();
  var parsed = rawDateHeader instanceof Date ? rawDateHeader : new Date(sourceRaw);
  if (isNaN(parsed.getTime())) {
    return {
      utcIso: '',
      londonDisplay: 'UNCONFIRMED_TIME',
      sourceRaw: sourceRaw,
      sourceTimezone: 'UNKNOWN'
    };
  }

  var tzMatch = sourceRaw.match(/([+-]\d{4}(?:\s*\([A-Z]{2,5}\))?|\b(?:UTC|GMT|BST|PST|PDT|EST|EDT|CST|CDT|HKT|SGT|CET|CEST)\b)$/i);
  var sourceTimezone = tzMatch ? tzMatch[1].trim() : 'UNSPECIFIED';

  var localDisplay;
  if (typeof Utilities !== 'undefined' && Utilities.formatDate) {
    localDisplay = Utilities.formatDate(parsed, tz, 'yyyy-MM-dd HH:mm z');
  } else {
    localDisplay = parsed.toISOString() + ' (' + tz + ')';
  }

  return {
    utcIso: parsed.toISOString(),
    londonDisplay: localDisplay,
    sourceRaw: sourceRaw,
    sourceTimezone: sourceTimezone
  };
}

function neutralizeFormulaInjection(text) {
  var str = String(text === null || text === undefined ? '' : text);
  if (/^[=+\-@]/.test(str)) {
    return "'" + str;
  }
  return str;
}

function redactSensitiveTokens(text) {
  if (!text) return '';
  var out = String(text);

  out = out.replace(
    /([?&](?:token|access_token|auth|auth_token|code|key|sig|signature|session|session_id|invite|invite_code|passcode|otp|ticket|hash|jwt)=)([^&\s"'<>]+)/gi,
    '$1[REDACTED]'
  );
  out = out.replace(
    /(https?:\/\/[^\s"'<>]*(?:hirevue|hackerrank|shl|codility|pymetrics|testgorilla|arcticshores|cappfinity|amberjack|talogy)[^\s"'<>]*\/)([A-Za-z0-9_\-]{12,})/gi,
    '$1[REDACTED_ASSESSMENT_TOKEN]'
  );
  out = out.replace(/\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\b/g, '[REDACTED_JWT]');
  out = out.replace(
    /\b((?:access|assessment|verification|invite|login|one-time|otp)\s*(?:code|token|pin|password|passcode)\s*[:#\-]?\s*)([A-Za-z0-9\-]{4,32})\b/gi,
    '$1[REDACTED]'
  );
  out = out.replace(/\b[A-Fa-f0-9]{24,}\b/g, '[REDACTED_HEX]');

  return out;
}
