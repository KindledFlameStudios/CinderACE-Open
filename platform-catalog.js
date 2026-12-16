// platform-catalog.js — ACE-03 capability catalog seam (validator + fail-safe
// loader helpers). Bundled local data only; this file performs NO network or
// remote-code work and never fetches anything itself.
//
// Loaded as a classic script by popup.html BEFORE popup.js. Exposes
// window.CinderACECatalog and a Node-compatible module export so tests and
// the baseline inventory execute this exact runtime file, never a frozen copy.
//
// Scope (ACE-03 containment slice):
//   - validateCatalog: structural validation of platform-catalog.json —
//     exactly the 13 current platform IDs, unique IDs, strict schema/keys
//     (no one global working boolean can sneak in), allowed enums for
//     adapter lifecycle / access observation / capability status, and DATED
//     evidence (date + source + scope) required for every observation.
//   - "No green beyond evidence": a capability may only be reported working
//     or partial with a valid, non-future dated observation and an explicit
//     scope. Nothing here certifies global or universal behavior.
//   - getCatalogHealth + parseAndValidate: absent, malformed, invalid or
//     stale catalogs are UNHEALTHY — callers must treat every platform's
//     support claim as unverifiable and advertise nothing as fully working.
//   - catalogStatusLine / formatPlatformNotes: pure, DOM-free text builders
//     for the popup's concise status line and progressive-disclosure notes.
//     Lifecycle, access observation and capability coverage are independent
//     dimensions and are rendered separately from any job result.
(function (root) {
  'use strict';

  // --- The 13 current platform IDs (ACE-03: exact set, no Kimi) -------------
  // These mirror the data-platform values of the popup's platform buttons and
  // the manifest's content-script hosts. A platform may only appear in the
  // catalog if it is one of these; anything else is a structural error.
  var CURRENT_PLATFORM_IDS = [
    'claude', 'chatgpt', 'gemini', 'grok', 'deepseek', 'perplexity', 'qwen',
    'copilot', 'kindroid', 'nomi', 'characterai', 'mistral', 'pi'
  ];

  var PLATFORM_NAMES = {
    claude: 'Claude',
    chatgpt: 'ChatGPT',
    gemini: 'Gemini',
    grok: 'Grok',
    deepseek: 'DeepSeek',
    perplexity: 'Perplexity',
    qwen: 'Qwen',
    copilot: 'Copilot',
    kindroid: 'Kindroid',
    nomi: 'Nomi',
    characterai: 'Character.ai',
    mistral: 'Mistral',
    pi: 'Pi'
  };

  var SUPPORTED_SCHEMA_VERSION = '1.0';

  // --- Allowed enums (BLUEPRINT §5.2 dimensions) ----------------------------
  var LIFECYCLES = ['supported', 'experimental', 'repairing', 'legacy'];
  var ACCESS_OBSERVATIONS = [
    'accessible', 'login-required', 'permission-denied', 'region-unverified',
    'unavailable', 'unknown'
  ];
  // observed-working/partial are the only "green-capable" statuses, and they
  // REQUIRE dated, scoped evidence (see validateCatalog).
  var CAPABILITY_STATUSES = [
    'observed-working', 'partial', 'degraded', 'unverified', 'unavailable'
  ];
  var GREEN_STATUSES = ['observed-working', 'partial'];
  var EVIDENCE_SOURCES = ['user-report', 'automated-test', 'fixture', 'live-certification'];

  var ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  var DAY_MS = 24 * 60 * 60 * 1000;

  function isValidIsoDate(value) {
    if (typeof value !== 'string') return false;
    var m = ISO_DATE_RE.exec(value);
    if (!m) return false;
    var d = new Date(value + 'T00:00:00Z');
    if (isNaN(d.getTime())) return false;
    // Round-trip: rejects 2026-02-31-style overflow dates.
    return d.toISOString().slice(0, 10) === value;
  }

  function isoToDate(value) {
    return isValidIsoDate(value) ? new Date(value + 'T00:00:00Z') : null;
  }

  function startOfUtcDay(date) {
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  }

  // Strict top-level keys — an unknown key (e.g. a blanket "working": true
  // boolean) is a validation error, so the schema cannot quietly grow a
  // global support claim.
  var TOP_LEVEL_KEYS = [
    'schemaVersion', 'catalogVersion', 'updatedAt', 'staleAfterDays',
    'evidenceScope', 'platforms', 'postContainmentCandidates'
  ];
  var PLATFORM_KEYS = ['id', 'name', 'adapter', 'access', 'capabilities'];
  var ADAPTER_KEYS = ['lifecycle', 'hosts', 'note'];
  var ACCESS_KEYS = ['observation', 'observedDate', 'source', 'scope', 'note'];
  var CAPABILITY_KEYS = ['id', 'status', 'observedDate', 'source', 'scope', 'note'];

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function hasOnlyKeys(obj, allowed) {
    for (var key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key) && allowed.indexOf(key) === -1) {
        return false;
      }
    }
    return true;
  }

  function nonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
  }

  function isHostList(value) {
    if (!Array.isArray(value) || value.length === 0) return false;
    for (var i = 0; i < value.length; i++) {
      if (!nonEmptyString(value[i])) return false;
    }
    return true;
  }

  function validatePlatform(p, now, errors) {
    var label = isPlainObject(p) && nonEmptyString(p.id) ? p.id : '(unnamed platform)';
    var fail = function (msg) { errors.push(label + ': ' + msg); };

    if (!isPlainObject(p)) { fail('entry must be an object'); return; }
    if (!hasOnlyKeys(p, PLATFORM_KEYS)) { fail('unknown fields (strict schema)'); return; }
    if (CURRENT_PLATFORM_IDS.indexOf(p.id) === -1) {
      fail('id is not one of the 13 current platform IDs');
      return;
    }
    if (!nonEmptyString(p.name)) { fail('name must be a non-empty string'); return; }

    // Adapter lifecycle — independent dimension 1.
    var adapter = p.adapter;
    if (!isPlainObject(adapter)) { fail('adapter block missing'); return; }
    if (!hasOnlyKeys(adapter, ADAPTER_KEYS)) { fail('adapter: unknown fields (strict schema)'); return; }
    if (LIFECYCLES.indexOf(adapter.lifecycle) === -1) {
      fail('adapter.lifecycle "' + String(adapter.lifecycle) + '" is not an allowed lifecycle');
    }
    if (!isHostList(adapter.hosts)) { fail('adapter.hosts must be a non-empty list of host strings'); }

    // Access observation — independent dimension 2 (dated).
    var access = p.access;
    if (!isPlainObject(access)) { fail('access block missing'); return; }
    if (!hasOnlyKeys(access, ACCESS_KEYS)) { fail('access: unknown fields (strict schema)'); return; }
    if (ACCESS_OBSERVATIONS.indexOf(access.observation) === -1) {
      fail('access.observation "' + String(access.observation) + '" is not an allowed observation');
    }
    if (!isValidIsoDate(access.observedDate)) {
      fail('access.observedDate must be a valid ISO date (YYYY-MM-DD)');
    } else {
      var accDate = isoToDate(access.observedDate);
      if (accDate && startOfUtcDay(accDate).getTime() > startOfUtcDay(now).getTime()) {
        fail('access.observedDate is in the future — no observation may be dated ahead of evidence');
      }
    }
    if (EVIDENCE_SOURCES.indexOf(access.source) === -1) {
      fail('access.source must be an allowed evidence source');
    }
    if (!nonEmptyString(access.scope)) { fail('access.scope must state the evidence scope'); }

    // Capability observations — independent dimension 3 (dated, per-capability).
    var caps = p.capabilities;
    if (!Array.isArray(caps) || caps.length === 0) {
      fail('capabilities must be a non-empty list');
      return;
    }
    var seenCaps = {};
    for (var i = 0; i < caps.length; i++) {
      var cap = caps[i];
      if (!isPlainObject(cap)) { fail('capability #' + (i + 1) + ' must be an object'); continue; }
      if (!hasOnlyKeys(cap, CAPABILITY_KEYS)) {
        fail('capability "' + String(cap.id) + '": unknown fields (strict schema)');
        continue;
      }
      var capLabel = nonEmptyString(cap.id) ? cap.id : '#' + (i + 1);
      if (seenCaps[capLabel]) { fail('duplicate capability id "' + capLabel + '"'); }
      seenCaps[capLabel] = true;
      if (!nonEmptyString(cap.id)) { fail('capability ' + capLabel + ': id must be a non-empty string'); }
      if (CAPABILITY_STATUSES.indexOf(cap.status) === -1) {
        fail('capability "' + capLabel + '": status "' + String(cap.status) + '" is not an allowed status');
      }
      if (!isValidIsoDate(cap.observedDate)) {
        fail('capability "' + capLabel + '": observedDate must be a valid ISO date');
      } else {
        var capDate = isoToDate(cap.observedDate);
        if (capDate && startOfUtcDay(capDate).getTime() > startOfUtcDay(now).getTime()) {
          fail('capability "' + capLabel + '": observedDate is in the future');
        }
      }
      if (EVIDENCE_SOURCES.indexOf(cap.source) === -1) {
        fail('capability "' + capLabel + '": source must be an allowed evidence source');
      }
      if (!nonEmptyString(cap.scope)) {
        fail('capability "' + capLabel + '": scope must state the evidence scope');
      }

      // NO GREEN BEYOND EVIDENCE: a working/partial claim carries nothing
      // extra to validate — the dated + scoped requirements above are the
      // whole point. Degraded/unverified/unavailable need the same dated
      // evidence so the UI never shows an undated guess either.
    }
  }

  // Validates structure, enums, the exact 13-ID set and dated evidence.
  // `now` defaults to the current time; tests pass a fixed Date.
  function validateCatalog(catalog, now) {
    var errors = [];
    if (now === undefined || now === null) now = new Date();

    if (!isPlainObject(catalog)) {
      errors.push('catalog must be a JSON object');
      return { ok: false, errors: errors };
    }
    if (!hasOnlyKeys(catalog, TOP_LEVEL_KEYS)) {
      errors.push('catalog: unknown top-level fields (strict schema — a global working flag is not allowed)');
      return { ok: false, errors: errors };
    }
    if (catalog.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
      errors.push('schemaVersion must be "' + SUPPORTED_SCHEMA_VERSION + '" (got "' + String(catalog.schemaVersion) + '")');
    }
    if (typeof catalog.catalogVersion !== 'number' || catalog.catalogVersion < 1 ||
        catalog.catalogVersion !== Math.floor(catalog.catalogVersion)) {
      errors.push('catalogVersion must be a positive integer');
    }
    if (!isValidIsoDate(catalog.updatedAt)) {
      errors.push('updatedAt must be a valid ISO date (YYYY-MM-DD)');
    }
    // updatedAt-vs-now semantics (future-dated, stale) are the HEALTH layer's
    // job, not structure — both fail safe in getCatalogHealth.
    if (typeof catalog.staleAfterDays !== 'number' || catalog.staleAfterDays < 1 ||
        catalog.staleAfterDays !== Math.floor(catalog.staleAfterDays)) {
      errors.push('staleAfterDays must be a positive integer');
    }
    if (!nonEmptyString(catalog.evidenceScope)) {
      errors.push('evidenceScope must describe what the bundled observations are (and are not)');
    }

    var platforms = catalog.platforms;
    if (!Array.isArray(platforms)) {
      errors.push('platforms must be an array');
      return { ok: false, errors: errors };
    }

    var seen = {};
    for (var i = 0; i < platforms.length; i++) {
      var p = platforms[i];
      if (isPlainObject(p) && nonEmptyString(p.id)) {
        if (seen[p.id]) errors.push('duplicate platform id "' + p.id + '"');
        seen[p.id] = true;
      }
      validatePlatform(p, now, errors);
    }

    // Exact set: all 13 current platforms, each exactly once, no extras.
    for (var j = 0; j < CURRENT_PLATFORM_IDS.length; j++) {
      if (!seen[CURRENT_PLATFORM_IDS[j]]) {
        errors.push('missing platform id "' + CURRENT_PLATFORM_IDS[j] + '" — all 13 current platforms must be represented');
      }
    }
    for (var id in seen) {
      if (Object.prototype.hasOwnProperty.call(seen, id) && CURRENT_PLATFORM_IDS.indexOf(id) === -1) {
        errors.push('platform id "' + id + '" is not a current platform — the catalog holds exactly the 13 current IDs');
      }
    }

    // Post-containment candidates are SEPARATE from current platforms: they
    // must not leak into `platforms` and must carry an explicit note.
    var candidates = catalog.postContainmentCandidates;
    if (candidates !== undefined && candidates !== null) {
      if (!Array.isArray(candidates)) {
        errors.push('postContainmentCandidates must be an array');
      } else {
        for (var k = 0; k < candidates.length; k++) {
          var c = candidates[k];
          if (!isPlainObject(c) || !nonEmptyString(c.id) || !nonEmptyString(c.note)) {
            errors.push('postContainmentCandidates[' + k + ']: needs id and an explicit note');
          } else if (CURRENT_PLATFORM_IDS.indexOf(c.id) !== -1) {
            errors.push('postContainmentCandidates[' + k + ']: id "' + c.id + '" is already a current platform');
          }
        }
      }
    }

    return { ok: errors.length === 0, errors: errors };
  }

  // --- Health / staleness (fail-safe "cannot advertise full support") ------
  // reason: 'ok' | 'missing' | 'malformed' | 'invalid' | 'future-dated' | 'stale'
  function getCatalogHealth(catalog, now) {
    if (now === undefined || now === null) now = new Date();
    if (catalog === null || catalog === undefined) {
      return { healthy: false, reason: 'missing' };
    }
    if (!isPlainObject(catalog)) {
      return { healthy: false, reason: 'malformed' };
    }
    var validation = validateCatalog(catalog, now);
    if (!validation.ok) {
      return { healthy: false, reason: 'invalid', errors: validation.errors };
    }
    var updated = isoToDate(catalog.updatedAt);
    if (!updated) {
      return { healthy: false, reason: 'malformed' };
    }
    var today = startOfUtcDay(now).getTime();
    if (startOfUtcDay(updated).getTime() > today) {
      return { healthy: false, reason: 'future-dated' };
    }
    var ageDays = Math.floor((today - startOfUtcDay(updated).getTime()) / DAY_MS);
    if (ageDays > catalog.staleAfterDays) {
      return { healthy: false, reason: 'stale', ageDays: ageDays };
    }
    return { healthy: true, reason: 'ok', ageDays: ageDays };
  }

  // Parse bundled text and fail safely. NEVER throws. The result of an
  // absent/malformed/invalid/stale catalog is an unhealthy health record —
  // a caller must not treat any platform as fully supported from it.
  function parseAndValidate(text, now) {
    if (now === undefined || now === null) now = new Date();
    if (typeof text !== 'string' || text.trim().length === 0) {
      return { ok: false, catalog: null, health: { healthy: false, reason: 'missing' }, errors: ['catalog text is empty or not a string'] };
    }
    var catalog = null;
    try {
      catalog = JSON.parse(text);
    } catch (err) {
      return { ok: false, catalog: null, health: { healthy: false, reason: 'malformed' }, errors: ['catalog is not valid JSON: ' + err.message] };
    }
    var validation = validateCatalog(catalog, now);
    var health = getCatalogHealth(catalog, now);
    return {
      ok: validation.ok && health.healthy,
      catalog: catalog,
      health: health,
      errors: validation.errors
    };
  }

  // --- UI text builders (pure; popup.js owns the DOM) -----------------------

  function capabilityLabel(capId) {
    var labels = {
      text: 'text extraction',
      reasoning: 'reasoning/thinking',
      metadata: 'thread metadata',
      media: 'media capture',
      voice: 'voice calls',
      diary: 'diary entries'
    };
    return labels[capId] || String(capId);
  }

  function statusPhrase(status) {
    switch (status) {
      case 'observed-working': return 'observed working';
      case 'partial': return 'partial';
      case 'degraded': return 'degraded';
      case 'unverified': return 'unverified';
      case 'unavailable': return 'reported unavailable';
      default: return String(status);
    }
  }

  var REASON_TEXT = {
    missing: 'Capability catalog is not available — per-platform coverage claims are hidden.',
    malformed: 'Capability catalog is malformed — per-platform coverage claims are hidden.',
    invalid: 'Capability catalog failed validation — per-platform coverage claims are hidden.',
    'future-dated': 'Capability catalog is dated in the future — coverage claims are hidden.',
    stale: 'Capability catalog is stale — per-platform coverage claims are hidden until it is refreshed.'
  };

  function latestObservationDate(platform) {
    var dates = [];
    if (platform.access && isValidIsoDate(platform.access.observedDate)) {
      dates.push(platform.access.observedDate);
    }
    var caps = platform.capabilities || [];
    for (var i = 0; i < caps.length; i++) {
      if (isValidIsoDate(caps[i].observedDate)) dates.push(caps[i].observedDate);
    }
    dates.sort();
    return dates.length ? dates[dates.length - 1] : null;
  }

  // One concise line for the popup's status region. Handles every fail-safe
  // case: no catalog, unhealthy catalog, or a detected/selected platform.
  // NEVER claims universal or global behavior; dated and scoped by design.
  // An unsupported page AND an unhealthy catalog each keep their own sentence
  // — neither truth may swallow the other.
  function catalogStatusLine(catalog, health, platformId) {
    var h = health || { healthy: false, reason: 'missing' };
    var parts = [];
    if (!platformId) {
      parts.push('No supported AI chat detected on this page — export is disabled until one is open. ' +
        'This is page detection only, not a statement about any platform\u2019s overall status.');
    }
    if (!h.healthy) {
      parts.push(REASON_TEXT[h.reason] || REASON_TEXT.missing);
      return parts.join(' ');
    }
    if (!platformId) {
      return parts.join(' ');
    }
    var platform = null;
    var platforms = (catalog && Array.isArray(catalog.platforms)) ? catalog.platforms : [];
    for (var i = 0; i < platforms.length; i++) {
      if (platforms[i] && platforms[i].id === platformId) { platform = platforms[i]; break; }
    }
    if (!platform) {
      // Healthy catalog but the platform is absent from it — fail safe.
      return 'Capability coverage for this platform is not in the bundled catalog — claims are hidden.';
    }
    var name = PLATFORM_NAMES[platformId] || platformId;
    var caps = platform.capabilities || [];
    var phrases = [];
    for (var c = 0; c < caps.length; c++) {
      phrases.push(capabilityLabel(caps[c].id) + ' ' + statusPhrase(caps[c].status));
    }
    var date = latestObservationDate(platform);
    var lifecycleText = (platform.adapter && platform.adapter.lifecycle)
      ? platform.adapter.lifecycle + ' adapter'
      : 'adapter lifecycle unknown';
    return name + ' — ' + lifecycleText + ' \u00b7 ' + phrases.join('; ') +
      '. Dated observation' + (date ? ' (' + date + ')' : '') +
      ' from one tested environment \u2014 not full certification.';
  }

  // Progressive-disclosure notes for the selected platform. Plain strings;
  // the popup renders them as text (textContent) so nothing is injected.
  function formatPlatformNotes(catalog, platformId) {
    var platforms = (catalog && Array.isArray(catalog.platforms)) ? catalog.platforms : [];
    var platform = null;
    for (var i = 0; i < platforms.length; i++) {
      if (platforms[i] && platforms[i].id === platformId) { platform = platforms[i]; break; }
    }
    if (!platform) return [];

    var notes = [];
    var adapter = platform.adapter || {};
    notes.push('Adapter lifecycle: ' + (adapter.lifecycle || 'unknown') + ' — hosts: ' +
      ((adapter.hosts || []).join(', ') || 'unlisted') + '.' +
      (adapter.note ? ' ' + adapter.note : ''));

    var access = platform.access || {};
    notes.push('Access (observed ' + (access.observedDate || 'undated') + ', ' + (access.source || 'source unknown') + '): ' +
      (access.observation || 'unknown') + '.' +
      (access.scope ? ' Scope: ' + access.scope + '.' : '') +
      (access.note ? ' ' + access.note : ''));

    var caps = platform.capabilities || [];
    for (var c = 0; c < caps.length; c++) {
      var cap = caps[c];
      notes.push(capabilityLabel(cap.id) + ': ' + statusPhrase(cap.status) +
        ' (observed ' + (cap.observedDate || 'undated') + ', ' + (cap.source || 'source unknown') + ').' +
        (cap.scope ? ' Scope: ' + cap.scope + '.' : '') +
        (cap.note ? ' ' + cap.note : ''));
    }
    notes.push('Evidence is a dated report from one tested environment — not live certification. ' +
      'Live per-platform certification is deferred (G2/PLAT-08/REL-02).');
    return notes;
  }

  var api = {
    SUPPORTED_SCHEMA_VERSION: SUPPORTED_SCHEMA_VERSION,
    CURRENT_PLATFORM_IDS: CURRENT_PLATFORM_IDS,
    PLATFORM_NAMES: PLATFORM_NAMES,
    LIFECYCLES: LIFECYCLES,
    ACCESS_OBSERVATIONS: ACCESS_OBSERVATIONS,
    CAPABILITY_STATUSES: CAPABILITY_STATUSES,
    GREEN_STATUSES: GREEN_STATUSES,
    EVIDENCE_SOURCES: EVIDENCE_SOURCES,
    isValidIsoDate: isValidIsoDate,
    validateCatalog: validateCatalog,
    getCatalogHealth: getCatalogHealth,
    parseAndValidate: parseAndValidate,
    catalogStatusLine: catalogStatusLine,
    formatPlatformNotes: formatPlatformNotes
  };

  root.CinderACECatalog = api;

  // Node-compatible export surface so tests and the baseline inventory
  // require this exact runtime file, never a frozen copy.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
