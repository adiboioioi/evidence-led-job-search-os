/**
 * Local Node.js test harness for running Tests.gs against all *.gs modules
 * without deploying to Google Apps Script or touching production trackers.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const dir = __dirname;
const files = [
  'Config.gs',
  'Queue.gs',
  'Sheets.gs',
  'Gmail.gs',
  'Vacancies.gs',
  'AI.gs',
  'Scheduler.gs',
  'Tests.gs'
];

const sandbox = {
  console,
  Date,
  Math,
  JSON,
  Object,
  Array,
  String,
  Number,
  Boolean,
  RegExp,
  Error,
  parseInt,
  isNaN,
  encodeURIComponent,
  Logger: {
    log: () => {}
  },
  PropertiesService: {
    getScriptProperties: () => ({
      getProperties: () => ({})
    })
  },
  Utilities: {
    DigestAlgorithm: { SHA_256: 'sha256' },
    computeDigest: (algo, text) => {
      const buf = crypto.createHash('sha256').update(String(text || ''), 'utf8').digest();
      return Array.from(buf).map((b) => (b > 127 ? b - 256 : b));
    },
    base64Decode: (str) => Array.from(Buffer.from(String(str || ''), 'base64')),
    base64EncodeWebSafe: (bytes) =>
      Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    newBlob: (data) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.from(data)
          : Buffer.from(String(data || ''), 'utf8');
      return {
        getBytes: () => Array.from(buf),
        getDataAsString: (enc) => buf.toString(enc && enc.toLowerCase() === 'utf-8' ? 'utf8' : 'utf8')
      };
    },
    formatDate: (date, tz) => {
      const d = date instanceof Date ? date : new Date(date);
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz || 'Europe/London',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZoneName: 'short'
      }).formatToParts(d);
      const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
      return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ${get('timeZoneName')}`;
    }
  },
  LockService: {
    getScriptLock: () => ({
      tryLock: () => true,
      releaseLock: () => {}
    })
  },
  SpreadsheetApp: undefined,
  Gmail: undefined,
  UrlFetchApp: undefined,
  ScriptApp: undefined
};

vm.createContext(sandbox);

for (const file of files) {
  const fullPath = path.join(dir, file);
  const code = fs.readFileSync(fullPath, 'utf8');
  vm.runInContext(code, sandbox, { filename: file });
}

const summary = vm.runInContext('runAllTests()', sandbox);
console.log(`Tests: ${summary.passed}/${summary.total} passed, ${summary.failed} failed`);
for (const r of summary.results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} - ${r.name}${r.error ? '\n  ' + r.error : ''}`);
}
if (summary.failed > 0) {
  process.exit(1);
}
