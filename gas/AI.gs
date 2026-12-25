/**
 * AI.gs — Optional Gemini API integration using structured JSON outputs and minimal context.
 *
 * Strict operational rules:
 * - Default AI_MODE is 'ANTIGRAVITY_QUEUE' and GEMINI_ENABLED = false.
 * - NEVER calls the Gemini API when Queue has no actionable items.
 * - Enforces MAX_AI_REQUESTS_PER_RUN and MAX_AI_TOKENS_PER_RUN budgets.
 * - Sends minimal redacted context only (no full email bodies, no private assessment tokens).
 * - Routes all proposed structured changes through submitAntigravityProposal() / Sheets validation
 *   so Gemini and Antigravity share the exact same deterministic validation and verification path.
 */

var GEMINI_PROPOSAL_SCHEMA = Object.freeze({
  type: 'OBJECT',
  properties: {
    action: {
      type: 'STRING',
      enum: ['PROPOSE_UPDATE', 'NEEDS_HUMAN_REVIEW', 'IGNORE']
    },
    leadId: { type: 'STRING' },
    confidence: {
      type: 'STRING',
      enum: ['HIGH', 'MEDIUM', 'LOW']
    },
    reasoning: { type: 'STRING' },
    patch: {
      type: 'OBJECT',
      properties: {
        status: { type: 'STRING' },
        nextAction: { type: 'STRING' },
        reviewOn: { type: 'STRING' },
        appliedOn: { type: 'STRING' },
        followUpOn: { type: 'STRING' },
        receiptContact: { type: 'STRING' },
        outcomeNotes: { type: 'STRING' }
      }
    }
  },
  required: ['action', 'confidence', 'reasoning']
});

function estimateTokens_(text) {
  return Math.ceil(String(text || '').length / 4);
}

function buildMinimalAiPrompt_(queueItem, cfg) {
  var schema = getTrackerSchema(queueItem.trackerKey, cfg);
  var compactPayload = {
    itemType: queueItem.itemType,
    tracker: schema.name,
    reportingTimezone: cfg.REPORTING_TIMEZONE,
    allowedStatuses: schema.allowedStatuses,
    protectedTerminalStatuses: cfg.PROTECTED_TERMINAL_STATUSES,
    context: queueItem.sanitizedContext
  };

  var jsonStr = redactSensitiveTokens(JSON.stringify(compactPayload));
  if (jsonStr.length > cfg.MAX_AI_INPUT_CHARS) {
    jsonStr = jsonStr.slice(0, cfg.MAX_AI_INPUT_CHARS) + '...[TRUNCATED]';
  }

  return [
    'You are a strict recruitment tracker triage assistant.',
    'Rules:',
    '1. Propose an update ONLY if the evidence unambiguously matches a single Lead ID.',
    '2. If multiple candidate leads exist and role/location/requisition is missing, return NEEDS_HUMAN_REVIEW.',
    '3. Never overwrite protected terminal statuses (Withdrawn, Offer, Rejected).',
    '4. Never infer Market/location from sender alone or personal rejection from a closed posting.',
    '5. Never include private assessment tokens, credentials, or leading formula characters (=,+,-,@).',
    'Input:',
    jsonStr
  ].join('\n');
}

function callGeminiStructured_(prompt, cfg) {
  if (!cfg.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not set in ScriptProperties.');
  }

  var url = cfg.GEMINI_ENDPOINT_BASE + '/' + encodeURIComponent(cfg.GEMINI_MODEL) + ':generateContent?key=' + encodeURIComponent(cfg.GEMINI_API_KEY);
  var body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 512,
      responseMimeType: 'application/json',
      responseSchema: GEMINI_PROPOSAL_SCHEMA
    }
  };

  var resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(body),
    muteHttpExceptions: true
  });

  var code = resp.getResponseCode();
  var text = resp.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error('Gemini API HTTP ' + code + ': ' + redactSensitiveTokens(text.slice(0, 200)));
  }

  var parsed = JSON.parse(text);
  var candidateText = parsed &&
    parsed.candidates &&
    parsed.candidates[0] &&
    parsed.candidates[0].content &&
    parsed.candidates[0].content.parts &&
    parsed.candidates[0].content.parts[0] &&
    parsed.candidates[0].content.parts[0].text;

  if (!candidateText) {
    throw new Error('Gemini API returned empty structured candidate');
  }

  var usage = parsed.usageMetadata || {};
  return {
    proposal: JSON.parse(candidateText),
    inputTokens: Number(usage.promptTokenCount || estimateTokens_(prompt)),
    outputTokens: Number(usage.candidatesTokenCount || estimateTokens_(candidateText))
  };
}

/**
 * Processes Queue items according to AI_MODE:
 * - 'ANTIGRAVITY_QUEUE' (default): returns handoff summary without calling Gemini.
 * - 'GEMINI_API' (when GEMINI_ENABLED=true): processes up to QUEUE_BATCH_SIZE items
 *   strictly within MAX_AI_REQUESTS_PER_RUN and MAX_AI_TOKENS_PER_RUN.
 * - Never calls the model when no pending work exists.
 *
 * @param {Object=} options { runId, cfg, stateSs, now }
 * @return {Object} Metrics and handoff summary
 */
function processPendingQueue(options) {
  var opts = options || {};
  var cfg = opts.cfg || getConfig();
  var runId = opts.runId || ('QUEUE-' + Date.now());
  var stateSs = opts.stateSs || openStateSpreadsheet(cfg);
  ensureStateSchema_(stateSs, cfg);
  var startMs = Date.now();

  var metrics = {
    runId: runId,
    pipeline: 'QUEUE_PROCESSOR',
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
    pendingCount: 0,
    proposalsProcessed: 0,
    proposalResults: [],
    skippedReason: ''
  };

  // Always consume private Sheets-based Antigravity proposals first (zero AI calls)
  var sheetHandoff = processSubmittedAntigravityProposals({ runId: runId, cfg: cfg, stateSs: stateSs });
  metrics.proposalsProcessed = sheetHandoff.processed;
  metrics.proposalResults = sheetHandoff.results;
  metrics.queueProcessed += sheetHandoff.processed;
  metrics.writesProposed += sheetHandoff.writesProposed;
  metrics.writesApplied += sheetHandoff.writesApplied;
  metrics.writesVerified += sheetHandoff.writesVerified;
  metrics.errors += sheetHandoff.rejectedOrRetried;

  // Reconcile Gmail verified completion checkpoint after processing private Sheets proposals
  var cpAfterSheets = reconcileGmailVerifiedCheckpoint(stateSs, cfg, { runId: runId });
  metrics.checkpointAdvanced = cpAfterSheets.advanced;
  metrics.checkpointAction = cpAfterSheets.action;
  metrics.unresolvedGmailQueueCount = cpAfterSheets.unresolvedCount;

  var items = getActionableQueueItems(stateSs, cfg.QUEUE_BATCH_SIZE, opts.now);
  metrics.pendingCount = items.length;

  // Hard rule: never call the model when no pending work exists
  if (items.length === 0) {
    metrics.skippedReason = sheetHandoff.processed > 0 ? 'SHEETS_PROPOSALS_PROCESSED' : 'NO_PENDING_WORK';
    metrics.durationMs = Date.now() - startMs;
    appendUsageMetrics(stateSs, metrics);
    return metrics;
  }

  // Default mode: retain external AI agent (Antigravity / Claude Code / Codex) for Queue analysis
  if (cfg.AI_MODE !== 'GEMINI_API' || !cfg.GEMINI_ENABLED) {
    metrics.skippedReason = sheetHandoff.processed > 0 ? 'SHEETS_PROPOSALS_PROCESSED_AGENT_ACTIVE' : 'AGENT_HANDOFF_ACTIVE';
    metrics.durationMs = Date.now() - startMs;
    appendUsageMetrics(stateSs, metrics);
    return metrics;
  }

  var totalTokensUsed = 0;

  for (var i = 0; i < items.length; i++) {
    if (metrics.aiRequests >= cfg.MAX_AI_REQUESTS_PER_RUN) {
      metrics.skippedReason = 'AI_REQUEST_LIMIT_REACHED';
      break;
    }

    var item = items[i];
    var prompt = buildMinimalAiPrompt_(item, cfg);
    var estInputTokens = estimateTokens_(prompt);

    if (totalTokensUsed + estInputTokens + 512 > cfg.MAX_AI_TOKENS_PER_RUN) {
      metrics.skippedReason = 'AI_TOKEN_BUDGET_REACHED';
      break;
    }

    try {
      acknowledgeQueueItem(item.queueId, 'gemini:' + cfg.GEMINI_MODEL, { cfg: cfg, stateSs: stateSs });
      metrics.aiRequests++;
      var aiRes = callGeminiStructured_(prompt, cfg);
      metrics.aiInputTokens += aiRes.inputTokens;
      metrics.aiOutputTokens += aiRes.outputTokens;
      totalTokensUsed += aiRes.inputTokens + aiRes.outputTokens;

      var proposal = aiRes.proposal || {};
      proposal.actor = 'gemini:' + cfg.GEMINI_MODEL;
      proposal.evidence = {
        sourceId: item.sourceId,
        evidenceSummary: proposal.reasoning || 'Gemini structured proposal'
      };

      var submitRes = submitAntigravityProposal(item.queueId, proposal, {
        runId: runId,
        cfg: cfg,
        stateSs: stateSs
      });

      if (proposal.action === 'PROPOSE_UPDATE') metrics.writesProposed++;
      if (submitRes.applied) metrics.writesApplied++;
      if (submitRes.verified) metrics.writesVerified++;
      if (!submitRes.ok) metrics.errors++;
      metrics.queueProcessed++;
    } catch (e) {
      metrics.errors++;
      updateQueueItem(stateSs, item.rowNumber, {
        status: 'RETRY',
        incrementAttempts: true,
        validationStatus: 'AI_ERROR',
        verificationStatus: 'SKIPPED',
        errorMessage: String(e && e.message ? e.message : e)
      }, cfg);
    }
  }

  metrics.durationMs = Date.now() - startMs;
  appendUsageMetrics(stateSs, metrics);
  return metrics;
}
