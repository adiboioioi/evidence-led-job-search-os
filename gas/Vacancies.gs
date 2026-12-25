/**
 * Vacancies.gs — Official vacancy source monitoring, conditional HTTP caching,
 * and deduplicated material-change detection.
 *
 * Responsibility boundary:
 * - New vacancy discovery, market research, and fit assessment remain with the
 *   evidence-led-job-search skill.
 * - Apps Script handles deterministic monitoring of already-tracked official URLs,
 *   ETag/Last-Modified caching in VacancyCache, and deduplicated material-change queueing.
 */

/**
 * Normalizes an HTML/text page body into stable meaningful text and extracts
 * recruitment availability signals (closed, open, deadline snippets).
 *
 * @param {string} rawHtml
 * @return {{normalizedText: string, contentHash: string, availabilitySignal: string, deadlineHint: string}}
 */
function normalizeVacancyPage(rawHtml) {
  var text = String(rawHtml || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, ' ')
    .replace(/\b(?:nonce|csrf|request_id|trace_id)\s*[:=]\s*["']?[A-Za-z0-9_\-]+["']?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  var availabilitySignal = 'LIVE_UNKNOWN';
  if (/no longer accepting|position has been filled|applications? (?:are )?closed|vacancy closed|job not found|page not found/i.test(text)) {
    availabilitySignal = 'CLOSED_OR_EXPIRED';
  } else if (/apply now|submit application|summer\s+2027|2027\s+intern|2027\s+graduate/i.test(text)) {
    availabilitySignal = 'OPEN_SIGNAL';
  }

  var deadlineMatch = text.match(/(?:closing date|deadline|apply by|applications close)\s*[:\-]?\s*([A-Za-z0-9,\s]{4,35})/i);
  var deadlineHint = deadlineMatch ? deadlineMatch[1].trim() : '';

  var hashBasis = [availabilitySignal, deadlineHint, text.slice(0, 8000)].join('|');
  var contentHash = computeSha256Hex(hashBasis).slice(0, 24);

  return {
    normalizedText: text.slice(0, 800),
    contentHash: contentHash,
    availabilitySignal: availabilitySignal,
    deadlineHint: deadlineHint
  };
}

/**
 * Determines whether a change between previous cache entry and current fetch is material.
 *
 * @param {Object|null} prevCache
 * @param {{httpStatus: number, contentHash: string, availabilitySignal: string, deadlineHint: string}} curr
 * @return {{material: boolean, summary: string}}
 */
function detectMaterialVacancyChange(prevCache, curr) {
  if (!prevCache) {
    if (curr.httpStatus === 404 || curr.httpStatus === 410 || curr.availabilitySignal === 'CLOSED_OR_EXPIRED') {
      return {
        material: true,
        summary: 'Initial check shows closed/unavailable (' + curr.httpStatus + ', ' + curr.availabilitySignal + ')'
      };
    }
    return { material: false, summary: 'Baseline cached' };
  }

  if (prevCache.httpStatus !== curr.httpStatus && (curr.httpStatus === 404 || curr.httpStatus === 410 || curr.httpStatus === 200)) {
    return {
      material: true,
      summary: 'HTTP status changed ' + prevCache.httpStatus + ' -> ' + curr.httpStatus
    };
  }

  if (prevCache.availabilitySignal !== curr.availabilitySignal) {
    return {
      material: true,
      summary: 'Availability signal changed ' + prevCache.availabilitySignal + ' -> ' + curr.availabilitySignal
    };
  }

  if (prevCache.contentHash !== curr.contentHash) {
    return {
      material: true,
      summary: 'Normalized page content changed (hash ' + prevCache.contentHash.slice(0, 8) + ' -> ' + curr.contentHash.slice(0, 8) + ')'
    };
  }

  return { material: false, summary: 'No material change' };
}

/**
 * Monitors official vacancy URLs for one or more trackers with caching and strict request caps.
 * Never mutates production trackers directly; enqueues material changes for the appropriate
 * Antigravity discovery skill (summer-internship-discovery or graphic-design-job-discovery).
 *
 * @param {Object=} options { runId, cfg, stateSs, trackerKeys, now }
 * @return {Object} Run metrics
 */
function runVacancyMonitoring(options) {
  var opts = options || {};
  var cfg = opts.cfg || getConfig();
  var runId = opts.runId || ('VAC-' + Date.now());
  var trackerKeys = opts.trackerKeys || ['PRIMARY_BOARD'];
  var stateSs = opts.stateSs || openStateSpreadsheet(cfg);
  ensureStateSchema_(stateSs, cfg);
  var now = opts.now || new Date();
  var startMs = Date.now();

  var metrics = {
    runId: runId,
    pipeline: 'VACANCY_MONITOR',
    mode: cfg.DRY_RUN ? 'DRY_RUN' : 'LIVE',
    gmailMessagesExamined: 0,
    duplicatesSkipped: 0,
    noiseDropped: 0,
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
    dryRunChanges: []
  };

  var cacheMap = loadVacancyCacheMap_(stateSs);
  var staleMs = cfg.VACANCY_STALE_HOURS * 60 * 60 * 1000;
  var fetchCap = Math.min(cfg.VACANCY_MAX_URLS_PER_RUN, cfg.MAX_URL_FETCH_PER_RUN);

  var candidates = [];
  for (var t = 0; t < trackerKeys.length; t++) {
    var sources = readTrackerResearchSources(trackerKeys[t], cfg);
    for (var s = 0; s < sources.length; s++) {
      if (/^skip\b/i.test(sources[s].decision)) continue;
      candidates.push(sources[s]);
    }
  }

  for (var i = 0; i < candidates.length && metrics.vacancyFetches < fetchCap; i++) {
    var item = candidates[i];
    var urlHash = computeSha256Hex(item.officialUrl).slice(0, 20);
    var prev = cacheMap[urlHash] || null;

    if (prev && prev.lastCheckedAt) {
      var ageMs = now.getTime() - new Date(prev.lastCheckedAt).getTime();
      if (ageMs < staleMs) continue;
    }

    var headers = { 'User-Agent': 'RecruitmentTrackerMonitor/1.0 (ReadOnly)' };
    if (prev && prev.etag) headers['If-None-Match'] = prev.etag;
    if (prev && prev.lastModified) headers['If-Modified-Since'] = prev.lastModified;

    metrics.vacancyFetches++;
    try {
      var resp = UrlFetchApp.fetch(item.officialUrl, {
        method: 'get',
        headers: headers,
        muteHttpExceptions: true,
        followRedirects: true
      });
      var code = resp.getResponseCode();
      var respHeaders = resp.getHeaders ? (resp.getHeaders() || {}) : {};
      var etag = getHeaderCaseInsensitive_(respHeaders, 'etag') || (prev ? prev.etag : '');
      var lastMod = getHeaderCaseInsensitive_(respHeaders, 'last-modified') || (prev ? prev.lastModified : '');

      if (code === 304 && prev) {
        metrics.vacancyCacheHits++;
        if (!cfg.DRY_RUN) {
          upsertVacancyCache_(stateSs, {
            rowNumber: prev.rowNumber,
            urlHash: urlHash,
            trackerKey: item.trackerKey,
            leadId: item.leadId,
            url: item.officialUrl,
            etag: etag,
            lastModified: lastMod,
            contentHash: prev.contentHash,
            httpStatus: prev.httpStatus,
            availabilitySignal: prev.availabilitySignal,
            lastCheckedAt: now.toISOString(),
            lastChangedAt: prev.lastChangedAt,
            changeSummary: '304 Not Modified'
          });
        }
        continue;
      }

      var body = code >= 200 && code < 400 ? resp.getContentText() : '';
      var parsed = normalizeVacancyPage(body);
      var curr = {
        httpStatus: code,
        contentHash: parsed.contentHash,
        availabilitySignal: code === 404 || code === 410 ? 'CLOSED_OR_EXPIRED' : parsed.availabilitySignal,
        deadlineHint: parsed.deadlineHint
      };
      var diff = detectMaterialVacancyChange(prev, curr);

      if (!cfg.DRY_RUN) {
        upsertVacancyCache_(stateSs, {
          rowNumber: prev ? prev.rowNumber : null,
          urlHash: urlHash,
          trackerKey: item.trackerKey,
          leadId: item.leadId,
          url: item.officialUrl,
          etag: etag,
          lastModified: lastMod,
          contentHash: curr.contentHash,
          httpStatus: curr.httpStatus,
          availabilitySignal: curr.availabilitySignal,
          lastCheckedAt: now.toISOString(),
          lastChangedAt: diff.material ? now.toISOString() : (prev ? prev.lastChangedAt : now.toISOString()),
          changeSummary: diff.summary
        });
      }

      if (diff.material) {
        var changeContext = {
          leadId: item.leadId,
          discoverySkill: item.discoverySkill,
          officialUrl: item.officialUrl,
          httpStatus: curr.httpStatus,
          availabilitySignal: curr.availabilitySignal,
          deadlineHint: curr.deadlineHint,
          changeSummary: diff.summary,
          note: 'Do not infer personal application rejection from a closed posting; hand off to ' + item.discoverySkill,
          excerpt: redactSensitiveTokens(parsed.normalizedText.slice(0, 400))
        };

        if (cfg.DRY_RUN) {
          metrics.queueEnqueued++;
          metrics.dryRunChanges.push(changeContext);
        } else {
          var enq = enqueuePendingItem(stateSs, {
            itemType: 'VACANCY_CHANGE',
            trackerKey: item.trackerKey,
            sourceId: item.leadId + ':' + curr.contentHash.slice(0, 8),
            fingerprint: computeSha256Hex('VACANCY_CHANGE|' + item.leadId + '|' + curr.contentHash + '|' + curr.httpStatus),
            sanitizedContext: changeContext,
            proposedPatch: null,
            validationStatus: 'NEEDS_DISCOVERY_SKILL_REVIEW'
          });
          if (enq.enqueued) metrics.queueEnqueued++;
        }
      }
    } catch (e) {
      metrics.errors++;
      appendAuditLog(stateSs, {
        runId: runId,
        pipeline: 'VACANCY_MONITOR',
        mode: metrics.mode,
        trackerKey: item.trackerKey,
        leadId: item.leadId,
        sourceId: item.officialUrl,
        action: 'VACANCY_FETCH_ERROR',
        validationStatus: 'N/A',
        verificationStatus: 'N/A',
        isError: true,
        details: String(e && e.message ? e.message : e)
      });
    }
  }

  metrics.durationMs = Date.now() - startMs;
  appendUsageMetrics(stateSs, metrics);
  return metrics;
}

function loadVacancyCacheMap_(stateSs) {
  var sheet = stateSs.getSheetByName('VacancyCache');
  var lastRow = sheet.getLastRow();
  var map = {};
  if (lastRow < 2) return map;
  var rows = sheet.getRange(2, 1, lastRow - 1, 12).getValues();
  for (var i = 0; i < rows.length; i++) {
    var hash = String(rows[i][0] || '').trim();
    if (!hash) continue;
    map[hash] = {
      rowNumber: i + 2,
      urlHash: hash,
      trackerKey: String(rows[i][1] || ''),
      leadId: String(rows[i][2] || ''),
      url: String(rows[i][3] || ''),
      etag: String(rows[i][4] || ''),
      lastModified: String(rows[i][5] || ''),
      contentHash: String(rows[i][6] || ''),
      httpStatus: Number(rows[i][7] || 0),
      availabilitySignal: String(rows[i][8] || ''),
      lastCheckedAt: rows[i][9] ? String(rows[i][9]) : '',
      lastChangedAt: rows[i][10] ? String(rows[i][10]) : '',
      changeSummary: String(rows[i][11] || '')
    };
  }
  return map;
}

function upsertVacancyCache_(stateSs, rec) {
  var sheet = stateSs.getSheetByName('VacancyCache');
  var rowVals = [
    rec.urlHash,
    rec.trackerKey,
    rec.leadId,
    rec.url,
    rec.etag || '',
    rec.lastModified || '',
    rec.contentHash || '',
    rec.httpStatus || 0,
    rec.availabilitySignal || '',
    rec.lastCheckedAt || '',
    rec.lastChangedAt || '',
    rec.changeSummary || ''
  ];
  if (rec.rowNumber) {
    sheet.getRange(rec.rowNumber, 1, 1, 12).setValues([rowVals]);
  } else {
    sheet.appendRow(rowVals);
  }
}

function getHeaderCaseInsensitive_(headers, target) {
  var lower = target.toLowerCase();
  var keys = Object.keys(headers || {});
  for (var i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === lower) return String(headers[keys[i]] || '');
  }
  return '';
}
