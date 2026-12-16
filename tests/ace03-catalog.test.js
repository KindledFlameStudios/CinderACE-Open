// ACE-03 containment tests: honest capability catalog + dated seed +
// stale-state fix (RUNTIME-05, UX-01).
//
// Every runtime behavior below executes the ACTUAL shipped code —
// platform-catalog.js (required as the Node-compatible seam the browser
// loads) and the popup bundle in the same order popup.html loads it
// (html-safe.js → export-core.js → platform-catalog.js → popup.js) — never a
// frozen copy. The bundled platform-catalog.json is read from disk, again
// not a frozen copy.
//
// LIVE-01..LIVE-14 are explicitly deferred (G2/PLAT-08/REL-02): nothing here
// certifies live platform behavior; it certifies that claims, UI state and
// docs stay inside the dated evidence.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadClassicBundle, evalInContext, REPO_ROOT } = require('./helpers/load-classic.js');
const catalogSeam = require('../platform-catalog.js');

// Fixed "today" for deterministic staleness/future-date behavior.
const NOW = new Date('2026-10-07T12:00:00Z');
const EVIDENCE_DATE = '2026-09-10';
const FIX_ACCEPTANCE_DATE = '2026-10-01';
const MISTRAL_ACCEPTANCE_DATE = '2026-10-04';
const NOMI_ACCEPTANCE_DATE = '2026-10-05';
const KINDROID_REPORT_DATE = '2026-10-07';

const CATALOG_JSON_PATH = path.join(REPO_ROOT, 'platform-catalog.json');
const CATALOG_JSON_TEXT = fs.readFileSync(CATALOG_JSON_PATH, 'utf8');
const bundledCatalog = JSON.parse(CATALOG_JSON_TEXT);

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function findPlatform(catalog, id) {
  return catalog.platforms.find((p) => p.id === id);
}

// ---------------------------------------------------------------------------
// 1. The bundled catalog: structure, 13 IDs, dated evidence
// ---------------------------------------------------------------------------

test('bundled platform-catalog.json validates against the real validator', () => {
  const validation = catalogSeam.validateCatalog(bundledCatalog, NOW);
  assert.deepEqual(validation.errors, [], `unexpected validation errors: ${validation.errors.join(' | ')}`);
  assert.equal(validation.ok, true);

  const loaded = catalogSeam.parseAndValidate(CATALOG_JSON_TEXT, NOW);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.health.healthy, true);
  assert.equal(loaded.health.reason, 'ok');
});

test('catalog represents exactly the 13 current platform IDs, unique, no extras', () => {
  assert.equal(bundledCatalog.platforms.length, 13, 'exactly 13 current platforms');
  const ids = bundledCatalog.platforms.map((p) => p.id);
  assert.equal(new Set(ids).size, 13, 'platform IDs must be unique');
  assert.deepEqual(
    [...ids].sort(),
    [...catalogSeam.CURRENT_PLATFORM_IDS].sort(),
    'catalog IDs must be exactly the current set (claude…pi)'
  );
});

test('catalog IDs match the popup.html platform buttons (single source of truth)', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'popup.html'), 'utf8');
  const buttons = [...html.matchAll(/data-platform="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(buttons.length, 13, 'popup has exactly 13 platform buttons');
  assert.deepEqual(
    [...new Set(buttons)].sort(),
    [...catalogSeam.CURRENT_PLATFORM_IDS].sort(),
    'every popup button maps to a catalog platform and vice versa'
  );
});

test('Replika is absent from active web/catalog wiring while saved-export compatibility remains', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
  const html = fs.readFileSync(path.join(REPO_ROOT, 'popup.html'), 'utf8');
  const js = fs.readFileSync(path.join(REPO_ROOT, 'popup.js'), 'utf8');
  assert.ok(!catalogSeam.CURRENT_PLATFORM_IDS.includes('replika'));
  assert.doesNotMatch(JSON.stringify(manifest), /replika|1637693156\.rsc\.cdn77\.org/i);
  assert.doesNotMatch(html, /data-platform="replika"|replika-memory-hint/i);
  assert.doesNotMatch(js, /hostname\.includes\('replika\.com'\)|currentState\.platform === 'replika'/);
  assert.match(js, /metadata\.companionName \|\| 'Replika'/, 'legacy conversion fallback remains');
  assert.match(fs.readFileSync(path.join(REPO_ROOT, 'export-themes.js'), 'utf8'), /replika:/, 'legacy theme remains');
  assert.match(fs.readFileSync(path.join(REPO_ROOT, 'pdf-export.js'), 'utf8'), /Replika's scraper carries/, 'legacy PDF formatter remains');
});

test('every platform carries adapter lifecycle, access and dated capabilities from allowed enums', () => {
  for (const p of bundledCatalog.platforms) {
    assert.ok(catalogSeam.LIFECYCLES.includes(p.adapter.lifecycle), `${p.id}: lifecycle enum`);
    assert.ok(catalogSeam.ACCESS_OBSERVATIONS.includes(p.access.observation), `${p.id}: access enum`);
    assert.ok(p.capabilities.length >= 1, `${p.id}: at least one capability`);
    for (const cap of p.capabilities) {
      assert.ok(catalogSeam.CAPABILITY_STATUSES.includes(cap.status), `${p.id}/${cap.id}: capability status enum`);
      assert.ok(catalogSeam.EVIDENCE_SOURCES.includes(cap.source), `${p.id}/${cap.id}: evidence source enum`);
      const acceptedCapability = ['chatgpt', 'perplexity', 'deepseek'].includes(p.id) ||
        (p.id === 'characterai' && cap.id === 'metadata');
      const expectedDate = p.id === 'kindroid' && cap.id === 'text' ? KINDROID_REPORT_DATE :
        (p.id === 'mistral' && cap.id === 'text' ? MISTRAL_ACCEPTANCE_DATE :
        (acceptedCapability ? FIX_ACCEPTANCE_DATE :
          (p.id === 'nomi' && cap.id === 'text' ? NOMI_ACCEPTANCE_DATE :
            EVIDENCE_DATE)));
      assert.equal(cap.observedDate, expectedDate, `${p.id}/${cap.id}: dated observation`);
      assert.ok(cap.scope.trim().length > 0, `${p.id}/${cap.id}: scoped observation`);
    }
    const expectedAccessDate = p.id === 'perplexity' ? FIX_ACCEPTANCE_DATE : EVIDENCE_DATE;
    assert.equal(p.access.observedDate, expectedAccessDate, `${p.id}: dated access observation`);
    assert.ok(catalogSeam.EVIDENCE_SOURCES.includes(p.access.source), `${p.id}: access source enum`);
    assert.ok(p.access.scope.trim().length > 0, `${p.id}: scoped access observation`);
  }
});

test('no platform is green beyond its evidence: working/partial claims are dated and scoped', () => {
  for (const p of bundledCatalog.platforms) {
    for (const cap of p.capabilities) {
      if (catalogSeam.GREEN_STATUSES.includes(cap.status)) {
        const acceptedCapability = ['chatgpt', 'perplexity', 'deepseek'].includes(p.id) ||
          (p.id === 'characterai' && cap.id === 'metadata');
        const expectedDate = p.id === 'kindroid' && cap.id === 'text' ? KINDROID_REPORT_DATE :
          (p.id === 'mistral' && cap.id === 'text' ? MISTRAL_ACCEPTANCE_DATE :
          (acceptedCapability ? FIX_ACCEPTANCE_DATE :
            (p.id === 'nomi' && cap.id === 'text' ? NOMI_ACCEPTANCE_DATE : EVIDENCE_DATE)));
        assert.equal(cap.observedDate, expectedDate, `${p.id}/${cap.id}: green claim must carry the observation date`);
        assert.ok(/tested|inspected|accepted|attempt|clean/i.test(cap.scope),
          `${p.id}/${cap.id}: green claim must cite its tested, inspected, or accepted scope`);
        assert.equal(cap.source, 'user-report', `${p.id}/${cap.id}: green claim source must be explicit`);
      }
    }
  }
});

test('catalog declares a staleness horizon and fail-safe schema version', () => {
  assert.equal(bundledCatalog.schemaVersion, catalogSeam.SUPPORTED_SCHEMA_VERSION);
  assert.ok(Number.isInteger(bundledCatalog.staleAfterDays) && bundledCatalog.staleAfterDays >= 1);
  assert.ok(catalogSeam.isValidIsoDate(bundledCatalog.updatedAt));
  assert.ok(bundledCatalog.evidenceScope.includes('not global certification'), 'evidence scope must state what the observations are NOT');
  assert.ok(bundledCatalog.evidenceScope.includes('LIVE-01'), 'evidence scope must state the live-certification deferral');
});

// ---------------------------------------------------------------------------
// 2. The tester’s dated observations, encoded exactly (2026-09-10, US environment)
// ---------------------------------------------------------------------------

test('ChatGPT: user accepted long-transcript capture fix, narrowly scoped to inspected full-length export', () => {
  const p = findPlatform(bundledCatalog, 'chatgpt');
  const text = p.capabilities.find((c) => c.id === 'text');
  assert.equal(text.status, 'observed-working');
  assert.equal(text.observedDate, FIX_ACCEPTANCE_DATE);
  assert.match(text.note, /beginning and end/);
  assert.match(text.note, /not individually certified/);
  assert.equal(p.adapter.lifecycle, 'supported');
  assert.match(p.adapter.note, /full\/max-length thread export/);
  assert.match(p.adapter.note, /2026-09-10 first-exchange cutoff is the historical defect/);
});

test('DeepSeek: latest user report records clean text and thinking on several attempts, without general certification', () => {
  const p = findPlatform(bundledCatalog, 'deepseek');
  const reasoning = p.capabilities.find((c) => c.id === 'reasoning');
  assert.equal(reasoning.status, 'observed-working');
  assert.equal(reasoning.observedDate, '2026-10-01');
  assert.match(reasoning.scope, /thinking appeared on several attempts/);
  assert.match(reasoning.scope, /conditions.*not specified/i);
  assert.match(reasoning.note, /historical 2026-09-10 report/);
  const text = p.capabilities.find((c) => c.id === 'text');
  assert.equal(text.status, 'observed-working');
  assert.equal(text.observedDate, '2026-10-01');
  assert.match(text.scope, /text capture was clean/);
  assert.match(p.adapter.note, /numeric preservation has fixture evidence only/i);
  assert.match(p.adapter.note, /accepted by the user as complete on 2026-10-01/i);
  assert.match(p.adapter.note, /further thinking diagnosis is deferred/i);
});

test('Qwen: inaccessible in the US test environment — region-unverified, NOT a global ban/dead claim', () => {
  const p = findPlatform(bundledCatalog, 'qwen');
  assert.equal(p.access.observation, 'region-unverified');
  assert.match(p.access.note, /US test environment/);
  assert.match(p.access.note, /NOT a claim of a global ban/, 'note must explicitly disclaim a global ban');
  // The enum itself is the guard against a ban/dead claim: 'region-unverified'
  // plus an unverified capability — never an 'unavailable' platform verdict.
  assert.ok(p.capabilities.every((c) => c.status === 'unverified'), 'no capability may be downgraded to unavailable from an access report');
  assert.equal(p.adapter.lifecycle, 'experimental', 'adapter ships but access/capability stay unverified');
});

test('Perplexity: accepted Brave extraction and PDF with browser-specific Comet policy limitation', () => {
  const p = findPlatform(bundledCatalog, 'perplexity');
  const text = p.capabilities.find((c) => c.id === 'text');
  assert.equal(text.status, 'observed-working');
  assert.equal(text.observedDate, FIX_ACCEPTANCE_DATE);
  assert.match(text.scope, /Brave/);
  assert.match(text.scope, /bulk export and improved PDF/);
  assert.match(text.note, /live certification in other browsers/);
  assert.equal(p.adapter.lifecycle, 'supported');
  assert.match(p.adapter.note, /Comet remains blocked/);
  assert.match(p.access.note, /browser-specific ExtensionsSettings policy/);
});

test('Kindroid: user accepts one-to-one V2 extraction while one audio source and broad coverage stay limited', () => {
  const p = findPlatform(bundledCatalog, 'kindroid');
  assert.equal(p.adapter.lifecycle, 'supported');
  assert.match(p.adapter.note, /user accepted build f9cc3cc for the tested one-to-one Kindroid V2 Brave extraction/);
  assert.match(p.adapter.note, /selected-format standalone call export/);
  assert.match(p.adapter.note, /PLAT-07 is complete for this scope/);
  assert.match(p.adapter.note, /one voice-note source still unverified and recorded as skipped/);
  assert.match(p.adapter.note, /unseen history and transcript\/gallery boundaries remain partial and unverified/);
  assert.match(p.adapter.note, /group coverage is not claimed/);
  const text = p.capabilities.find((c) => c.id === 'text');
  assert.equal(text.status, 'observed-working');
  assert.equal(text.observedDate, '2026-10-07');
  assert.match(text.scope, /one-to-one Kindroid V2 Brave extraction using accepted build f9cc3cc/);
  assert.match(text.scope, /no group or unseen-history coverage implied/);
  assert.match(text.note, /user accepted the tested one-to-one V2 Brave extraction and full-call\/title follow-up/);
  assert.match(text.note, /One voice-note source was still unverified/);
  assert.match(text.note, /gallery\/transcript\/unseen-history boundaries plus group coverage remain unverified/);
  assert.doesNotMatch(text.note, /live retest remains pending/);
});

test('Nomi: one conversation is accepted; unseen history and album/video limits stay scoped', () => {
  const p = findPlatform(bundledCatalog, 'nomi');
  const text = p.capabilities.find((c) => c.id === 'text');
  assert.equal(text.status, 'partial');
  assert.equal(text.observedDate, '2026-10-05');
  assert.match(text.scope, /One full tested conversation accepted by the user in Brave/);
  assert.match(text.scope, /no cross-thread or unseen-history coverage implied/);
  assert.match(text.note, /actual user text and in-conversation images/);
  assert.match(text.note, /accepted.*tested photo-album export in build dec42d5/);
  assert.match(text.note, /Requested-history coverage across unseen content remains unverified/);
  assert.match(p.adapter.note, /Nomi video export is unverified\/deferred/);
  assert.match(p.adapter.note, /unsupported video control is hidden/);
  assert.match(p.adapter.note, /bulk ZIP includes captured images regardless of the single-export checkbox/i);
  assert.match(p.adapter.note, /bounded WebP normalization to validated PNG has synthetic bridge\/caller evidence/i);
});

test('Character.ai: user accepted the derived-title fallback while the captured title stays explicitly derived', () => {
  const p = findPlatform(bundledCatalog, 'characterai');
  const text = p.capabilities.find((c) => c.id === 'text');
  assert.equal(text.status, 'observed-working');
  const metadata = p.capabilities.find((c) => c.id === 'metadata');
  assert.equal(metadata.status, 'observed-working');
  assert.equal(metadata.observedDate, FIX_ACCEPTANCE_DATE);
  assert.match(metadata.scope, /accepted as complete/);
  assert.match(metadata.note, /derived.*not a captured site conversation title/i);
});

test('Mistral: user accepted the tested Brave bounce/capture repair with narrow output scope', () => {
  const p = findPlatform(bundledCatalog, 'mistral');
  const text = p.capabilities.find((c) => c.id === 'text');
  assert.equal(text.status, 'observed-working');
  assert.equal(text.observedDate, '2026-10-04');
  assert.match(text.scope, /2026-10-04 Brave retest of build eb4ba9b.*panned to the top and bottom normally, shaking was gone, and the export looked intact/i);
  assert.match(text.note, /acceptance closes the bounce\/capture repair for this test and reported output only/i);
  assert.match(p.adapter.note, /2026-10-04.*accepted build eb4ba9b in Brave.*earthquake-like shaking is gone.*export looks intact/i);
  assert.match(p.adapter.note, /earlier 039aa3e retest shook.*passive probe traced an empty old scroll target and toggles of already-mounted reasoning/i);
  assert.match(p.adapter.note, /separate legacy whitespace issue remains unverified/i);
});

test('Pi: works in the tested scenario; demand/value is a product judgment, not a capability failure', () => {
  const p = findPlatform(bundledCatalog, 'pi');
  const text = p.capabilities.find((c) => c.id === 'text');
  assert.equal(text.status, 'observed-working');
  assert.match(text.note, /product judgment, not a capability failure/);
});

test('Claude/Gemini/Grok/Copilot: functional in tested scenarios — scoped, not universal certification', () => {
  for (const id of ['claude', 'gemini', 'grok', 'copilot']) {
    const p = findPlatform(bundledCatalog, id);
    assert.equal(p.adapter.lifecycle, 'supported');
    const text = p.capabilities.find((c) => c.id === 'text');
    assert.equal(text.status, 'observed-working');
    assert.match(p.access.note, /unmentioned in his defect list/, `${id}: evidence basis stated`);
    assert.ok(
      !/certifies all|all capabilities are|every capability is|all hosts are|fully certified/i.test(text.note),
      `${id}: green claim must stay scoped`
    );
  }
  const copilot = findPlatform(bundledCatalog, 'copilot');
  assert.match(copilot.capabilities.find((c) => c.id === 'text').note, /M365/, 'M365 must stay unclaimed');
});

test('Kimi: NOT among the 13 — post-containment candidate note only, no support claim', () => {
  const ids = bundledCatalog.platforms.map((p) => p.id);
  assert.ok(!ids.includes('kimi'), 'kimi must not be a current platform');
  assert.equal(bundledCatalog.platforms.length, 13, 'current platform count stays 13');
  const candidate = bundledCatalog.postContainmentCandidates.find((c) => c.id === 'kimi');
  assert.ok(candidate, 'kimi appears only as a clearly separate post-containment candidate');
  assert.match(candidate.note, /NOT a current adapter/);
  assert.match(candidate.note, /count stays 13/);

  // And nothing else in the runtime drifts Kimi into the current set.
  const html = fs.readFileSync(path.join(REPO_ROOT, 'popup.html'), 'utf8');
  assert.ok(!/data-platform="kimi"/.test(html), 'no Kimi platform button');
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
  const hosts = JSON.stringify(manifest.host_permissions);
  const scripts = JSON.stringify(manifest.content_scripts);
  assert.ok(!/kimi/i.test(hosts) && !/kimi/i.test(scripts), 'no Kimi host permission or content script');
});

test('cloud OAuth relay host permission stays scoped', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
  const paymentHosts = manifest.host_permissions.filter(host => /payments|cinderbot\.workers\.dev/i.test(host));
  assert.deepEqual(paymentHosts, ['https://payments.kindledflamestudios.com/*']);
});

// ---------------------------------------------------------------------------
// 3. Fail-safe catalog behavior: absent/malformed/invalid/stale cannot
//    advertise full support (RUNTIME-05 stale-health leg)
// ---------------------------------------------------------------------------

test('parseAndValidate: garbage text fails safely as malformed with no catalog', () => {
  const loaded = catalogSeam.parseAndValidate('{not json at all', NOW);
  assert.equal(loaded.ok, false);
  assert.equal(loaded.catalog, null);
  assert.equal(loaded.health.healthy, false);
  assert.equal(loaded.health.reason, 'malformed');
});

test('parseAndValidate: empty/absent text fails safely as missing', () => {
  for (const bad of ['', '   ', null, undefined]) {
    const loaded = catalogSeam.parseAndValidate(bad, NOW);
    assert.equal(loaded.ok, false);
    assert.equal(loaded.health.reason, 'missing');
  }
});

test('health: a catalog older than its staleness horizon is STALE and unhealthy', () => {
  const stale = clone(bundledCatalog);
  stale.updatedAt = '2026-01-01'; // > 90 days before NOW (2026-09-11)
  const health = catalogSeam.getCatalogHealth(stale, NOW);
  assert.equal(health.healthy, false);
  assert.equal(health.reason, 'stale');
  assert.ok(health.ageDays > stale.staleAfterDays);
});

test('health: a future-dated catalog is unhealthy', () => {
  const future = clone(bundledCatalog);
  future.updatedAt = '2027-01-01';
  const health = catalogSeam.getCatalogHealth(future, NOW);
  assert.equal(health.healthy, false);
  assert.equal(health.reason, 'future-dated');
});

test('health: missing updatedAt or unparseable structure is unhealthy', () => {
  const noDate = clone(bundledCatalog);
  delete noDate.updatedAt;
  assert.equal(catalogSeam.getCatalogHealth(noDate, NOW).healthy, false);
  assert.equal(catalogSeam.getCatalogHealth('a string', NOW).healthy, false);
  assert.equal(catalogSeam.getCatalogHealth(null, NOW).healthy, false);
});

function assertInvalid(mutator, expectedFragment) {
  const mutated = clone(bundledCatalog);
  mutator(mutated);
  const validation = catalogSeam.validateCatalog(mutated, NOW);
  assert.equal(validation.ok, false, 'mutation must be rejected');
  assert.ok(
    validation.errors.some((e) => e.includes(expectedFragment)),
    `expected an error mentioning "${expectedFragment}", got: ${validation.errors.join(' | ')}`
  );
  const loaded = catalogSeam.parseAndValidate(JSON.stringify(mutated), NOW);
  assert.equal(loaded.ok, false);
  assert.equal(loaded.health.healthy, false, 'unhealthy catalog cannot advertise support');
}

test('structure mutations are all rejected (fail-closed validation)', () => {
  assertInvalid((c) => { c.platforms.pop(); }, 'missing platform id');
  assertInvalid((c) => { c.platforms.push(clone(c.platforms[0])); }, 'duplicate platform id');
  assertInvalid((c) => { c.platforms.push({ id: 'kimi', name: 'Kimi' }); }, 'not one of the 13 current platform IDs');
  assertInvalid((c) => { c.schemaVersion = '2.0'; }, 'schemaVersion');
  assertInvalid((c) => { c.platforms = 'all 14 work'; }, 'platforms must be an array');
  assertInvalid((c) => { delete c.platforms[0].adapter; }, 'adapter block missing');
  assertInvalid((c) => { c.platforms[0].adapter.lifecycle = 'banned'; }, 'not an allowed lifecycle');
  assertInvalid((c) => { c.platforms[0].access.observation = 'banned-everywhere'; }, 'not an allowed observation');
  assertInvalid((c) => { delete c.platforms[0].capabilities[0].observedDate; }, 'observedDate');
  assertInvalid((c) => { c.platforms[0].capabilities[0].observedDate = '2027-01-01'; }, 'in the future');
  assertInvalid((c) => { c.platforms[0].capabilities[0].scope = ''; }, 'scope must state the evidence scope');
  assertInvalid((c) => { c.updatedAt = 'not-a-date'; }, 'updatedAt');
  assertInvalid((c) => { c.staleAfterDays = 0; }, 'staleAfterDays');
  assertInvalid((c) => { c.working = true; }, 'unknown top-level fields (strict schema — a global working flag is not allowed)');
  assertInvalid((c) => { c.postContainmentCandidates = [{ id: 'claude', note: 'x' }]; }, 'already a current platform');
});

test('unhealthy or absent catalog CANNOT produce a platform support line', () => {
  const cases = [
    [null, { healthy: false, reason: 'missing' }],
    [bundledCatalog, { healthy: false, reason: 'malformed' }],
    [bundledCatalog, { healthy: false, reason: 'invalid' }],
    [bundledCatalog, { healthy: false, reason: 'stale' }],
    [bundledCatalog, { healthy: false, reason: 'future-dated' }]
  ];
  for (const [catalog, health] of cases) {
    const line = catalogSeam.catalogStatusLine(catalog, health, 'claude');
    assert.match(line, /hidden|unavailable|stale/i, 'limitation must be visible');
    assert.ok(!/observed working|fully supported|works/i.test(line), 'no support claim from an unhealthy catalog');
  }
});

test('status line for a healthy catalog: dated, scoped, never "full certification"', () => {
  const line = catalogSeam.catalogStatusLine(bundledCatalog, { healthy: true, reason: 'ok' }, 'claude');
  assert.match(line, /Claude/);
  assert.match(line, /supported adapter/);
  assert.match(line, /2026-09-10/, 'observation date must be visible');
  assert.match(line, /not full certification/);
  assert.ok(!/all platforms|every platform|works everywhere/i.test(line));

  const degraded = catalogSeam.catalogStatusLine(bundledCatalog, { healthy: true, reason: 'ok' }, 'chatgpt');
  assert.match(degraded, /supported adapter/);
  assert.match(degraded, /observed working/);

  const unknown = catalogSeam.catalogStatusLine(bundledCatalog, { healthy: true, reason: 'ok' }, null);
  assert.match(unknown, /No supported AI chat detected/);
  assert.match(unknown, /not a statement about any platform/, 'unsupported page must not imply global shutdown');
});

test('notes: progressive disclosure content carries the exact dated observations', () => {
  const chatgptNotes = catalogSeam.formatPlatformNotes(bundledCatalog, 'chatgpt').join('\n');
  assert.match(chatgptNotes, /full\/max-length/);
  assert.match(chatgptNotes, /2026-09-10 first-exchange cutoff/);
  assert.match(chatgptNotes, /2026-10-01/);
  assert.match(chatgptNotes, /not live certification/);

  const qwenNotes = catalogSeam.formatPlatformNotes(bundledCatalog, 'qwen').join('\n');
  assert.match(qwenNotes, /region-unverified/);
  assert.match(qwenNotes, /NOT a claim of a global ban/);

  const missing = catalogSeam.formatPlatformNotes(bundledCatalog, 'kimi');
  assert.deepEqual(missing, [], 'non-catalog platform (Kimi) gets no notes');
});

// ---------------------------------------------------------------------------
// 4. Runtime behavior: detectPlatform stale-state fix + export gate
//    (real popup.js in the vm bundle the browser loads)
// ---------------------------------------------------------------------------

function makeChromeStub({ activeTab, fetchMode }) {
  const state = { queryCalls: 0, messages: [] };
  const chrome = {
    runtime: {
      sendMessage() { return Promise.resolve({}); },
      onMessage: { addListener() {} },
      getURL(p) { return 'chrome-extension://test/' + p; }
    },
    storage: {
      local: {
        get() { return Promise.resolve({}); },
        set() { return Promise.resolve(); },
        remove() { return Promise.resolve(); }
      }
    },
    tabs: {
      query() {
        state.queryCalls++;
        return Promise.resolve(activeTab ? [activeTab] : []);
      },
      get() { return Promise.reject(new Error('tab not found')); },
      sendMessage(tabId, msg) {
        state.messages.push({ tabId, msg });
        return Promise.resolve({
          success: true,
          data: { metadata: { title: 't' }, messages: [{ role: 'user', content: 'hi' }] }
        });
      },
      create() {}
    }
  };
  // Use the observation date for healthy-catalog fixtures. Real stale and
  // future dates are tested separately; production still uses today's date.
  const extraGlobals = { chrome, Date: class extends Date {
    constructor(...args) { super(...(args.length ? args : [NOW.getTime()])); }
  } };
  if (fetchMode === 'reject') {
    extraGlobals.fetch = () => Promise.reject(new Error('network disabled in tests'));
  } else if (fetchMode === 'catalog') {
    extraGlobals.fetch = () => Promise.resolve({ ok: true, text: () => Promise.resolve(CATALOG_JSON_TEXT) });
  } else if (fetchMode === 'http404') {
    extraGlobals.fetch = () => Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') });
  }
  return { chrome, state, extraGlobals };
}

function makeBundle(chrome, extraGlobals, extraSetup) {
  const bundle = loadClassicBundle(
    ['export-themes.js', 'html-safe.js', 'export-core.js', 'platform-catalog.js', 'popup.js'],
    Object.assign({ chrome }, extraGlobals || {})
  );
  evalInContext(bundle.context, `
    globalThis.__statuses = [];
    const __origShow = showStatus;
    showStatus = function (message, type) {
      globalThis.__statuses.push({ m: String(message), t: type || 'info' });
      return __origShow(message, type);
    };
    elements.statusMessage = { textContent: '', className: '' };
    globalThis.__T = {
      detectPlatform: detectPlatform,
      handleExport: handleExport,
      loadPlatformCatalog: loadPlatformCatalog,
      renderCatalogStatus: renderCatalogStatus,
      handleTabChanged: handleTabChanged,
      isInFlight: function () { return exportInFlight; }
    };
  `);
  if (extraSetup) evalInContext(bundle.context, extraSetup);
  return bundle;
}

// Let pending microtasks (tab query → detection → then-chain) settle.
const flush = () => new Promise((r) => setImmediate(() => setImmediate(r)));

test('detectPlatform: stale prior platform is CLEARED on an unsupported active URL', async () => {
  const { chrome } = makeChromeStub({ activeTab: { id: 7, url: 'https://example.com/some/page' } });
  const bundle = makeBundle(chrome);
  evalInContext(bundle.context, `
    currentState.platform = 'claude';       // stale preset / previous tab
    currentState.tabUrl = 'https://claude.ai/chat/x';
  `);
  await evalInContext(bundle.context, 'detectPlatform()');
  const after = evalInContext(bundle.context, 'JSON.stringify({ p: currentState.platform, u: currentState.tabUrl })');
  const parsed = JSON.parse(after);
  assert.equal(parsed.p, null, 'unsupported host must clear the retained platform');
  assert.equal(parsed.u, 'https://example.com/some/page', 'tabUrl reflects the actual (unsupported) page');
});

test('detectPlatform: missing tab URL clears the platform too', async () => {
  const { chrome } = makeChromeStub({ activeTab: { id: 7 } });
  const bundle = makeBundle(chrome);
  evalInContext(bundle.context, `currentState.platform = 'gemini'; currentState.tabUrl = 'https://gemini.google.com/x';`);
  await evalInContext(bundle.context, 'detectPlatform()');
  const parsed = JSON.parse(evalInContext(bundle.context, 'JSON.stringify({ p: currentState.platform, u: currentState.tabUrl })'));
  assert.equal(parsed.p, null);
  assert.equal(parsed.u, '');
});

test('detectPlatform: no active tab at all clears the platform', async () => {
  const { chrome } = makeChromeStub({ activeTab: null });
  const bundle = makeBundle(chrome);
  evalInContext(bundle.context, `currentState.platform = 'pi'; currentState.tabUrl = 'https://pi.ai/x';`);
  await evalInContext(bundle.context, 'detectPlatform()');
  assert.equal(evalInContext(bundle.context, 'currentState.platform'), null);
});

test('detectPlatform: unreadable URL fails safely — platform cleared, not retained', async () => {
  const { chrome } = makeChromeStub({ activeTab: { id: 7, url: 'ht!tp://bad url \\:x' } });
  const bundle = makeBundle(chrome);
  evalInContext(bundle.context, `currentState.platform = 'claude'; currentState.tabUrl = 'https://claude.ai/chat/x';`);
  await evalInContext(bundle.context, 'detectPlatform()');
  const parsed = JSON.parse(evalInContext(bundle.context, 'JSON.stringify({ p: currentState.platform, u: currentState.tabUrl })'));
  assert.equal(parsed.p, null, 'unreadable URL must clear the platform (never the prior one)');
  assert.equal(parsed.u, '', 'unreadable URL must not be kept as a usable source URL');
});

test('detectPlatform: supported URLs are still detected (no regression)', async () => {
  for (const [url, expected] of [
    ['https://chatgpt.com/c/abc', 'chatgpt'],
    ['https://claude.ai/chat/abc', 'claude'],
    ['https://pi.ai/talk', 'pi'],
    ['https://chat.mistral.ai/chat/abc', 'mistral'],
    ['https://copilot.microsoft.com/', 'copilot']
  ]) {
    const { chrome } = makeChromeStub({ activeTab: { id: 7, url } });
    const bundle = makeBundle(chrome);
    await evalInContext(bundle.context, 'detectPlatform()');
    assert.equal(evalInContext(bundle.context, 'currentState.platform'), expected, url);
  }
});

test('a stale prior preset cannot allow export from an unsupported page', async () => {
  const { chrome, state } = makeChromeStub({ activeTab: { id: 7, url: 'https://example.com/after-nav' } });
  const bundle = makeBundle(chrome);
  evalInContext(bundle.context, `
    currentState.platform = 'claude';   // stale preset from the previous page
  `);
  await evalInContext(bundle.context, 'detectPlatform()');
  await evalInContext(bundle.context, 'handleExport()');

  assert.equal(state.messages.length, 0, 'no EXTRACT_CONVERSATION may be sent from an unsupported page');
  assert.equal(evalInContext(bundle.context, 'currentState.platform'), null);
  const s = evalInContext(bundle.context, 'globalThis.__statuses').at(-1);
  assert.match(s.m, /Please select a platform/);
  assert.equal(s.t, 'error');
  assert.equal(evalInContext(bundle.context, 'globalThis.__T.isInFlight()'), false, 'guard released');
});

test('tab-change flow: supported → unsupported clears platform AND dependent selected UI state', async () => {
  const { chrome } = makeChromeStub({ activeTab: { id: 7, url: 'https://example.com/after-nav' } });
  const bundle = makeBundle(chrome, null, `
    elements.userNameInput = { value: '' };
    elements.aiNameInput = { value: '' };
    elements.savePresetCheckbox = { checked: false };
    elements.includeImagesLabel = { style: {} };
    elements.diaryModeLabel = { style: {} };
    elements.includeAudioLabel = { style: {} };
    elements.themeToggle = { textContent: '' };
    elements.platformCatalogLine = { textContent: '' };
    elements.platformCatalogDetails = { style: {} };
    elements.platformCatalogNotes = { textContent: '' };
    currentState.platform = 'claude';
    currentState.tabUrl = 'https://claude.ai/chat/x';
    currentState._catalog = { catalog: null, health: { healthy: false, reason: 'missing' } };
    globalThis.__updateCalls = 0;
    const __origUpdateUI = updateUI;
    updateUI = function () { globalThis.__updateCalls++; return __origUpdateUI.apply(this, arguments); };
  `);
  evalInContext(bundle.context, 'handleTabChanged()');
  await flush();

  assert.equal(evalInContext(bundle.context, 'currentState.platform'), null, 'platform cleared on unsupported page');
  assert.ok(evalInContext(bundle.context, 'globalThis.__updateCalls') >= 1, 'dependent selected UI state was refreshed');
  const line = evalInContext(bundle.context, 'elements.platformCatalogLine.textContent');
  assert.match(line, /No supported AI chat detected/, 'status region reports the unsupported page');
  assert.match(line, /hidden/, 'catalog limitation is also visible (independent dimension)');
});

// ---------------------------------------------------------------------------
// 5. Popup catalog load + render: fail-safe, separate from job status (UX-01)
// ---------------------------------------------------------------------------

test('loadPlatformCatalog: healthy load yields the real catalog and healthy health', async () => {
  const { chrome, extraGlobals } = makeChromeStub({ activeTab: null, fetchMode: 'catalog' });
  const bundle = makeBundle(chrome, extraGlobals);
  const result = JSON.parse(await evalInContext(bundle.context, `
    (async () => {
      const r = await loadPlatformCatalog();
      return JSON.stringify({ healthy: r.health.healthy, reason: r.health.reason, count: r.catalog ? r.catalog.platforms.length : -1 });
    })()
  `));
  assert.deepEqual(result, { healthy: true, reason: 'ok', count: 13 });
});

test('loadPlatformCatalog: absent/malformed fetch fails safely — no support claims possible', async () => {
  for (const mode of ['reject', 'http404']) {
    const { chrome, extraGlobals } = makeChromeStub({ activeTab: null, fetchMode: mode });
    const bundle = makeBundle(chrome, extraGlobals);
    const result = JSON.parse(await evalInContext(bundle.context, `
      (async () => {
        const r = await loadPlatformCatalog();
        return JSON.stringify({ healthy: r.health.healthy, reason: r.health.reason, catalog: r.catalog === null });
      })()
    `));
    assert.equal(result.healthy, false, `fetch mode ${mode} must fail safe`);
    assert.equal(result.catalog, true);
  }
});

test('renderCatalogStatus: healthy catalog renders the dated, scoped line in its OWN region', async () => {
  const { chrome, extraGlobals } = makeChromeStub({ activeTab: null, fetchMode: 'catalog' });
  const bundle = makeBundle(chrome, extraGlobals, `
    elements.platformCatalogLine = { textContent: '' };
    elements.platformCatalogDetails = { style: {} };
    elements.platformCatalogNotes = { textContent: '' };
    elements.statusMessage = { textContent: '✓ Conversation downloaded!', className: 'success' };
    currentState.platform = 'claude';
  `);
  evalInContext(bundle.context, '(async () => { currentState._catalog = await loadPlatformCatalog(); })()');
  await flush();
  await evalInContext(bundle.context, 'renderCatalogStatus()');

  const line = evalInContext(bundle.context, 'elements.platformCatalogLine.textContent');
  assert.match(line, /Claude/);
  assert.match(line, /2026-09-10/);
  assert.match(line, /not full certification/);

  const notes = evalInContext(bundle.context, 'elements.platformCatalogNotes.textContent');
  assert.match(notes, /Adapter lifecycle: supported/);
  assert.match(notes, /2026-09-10/);
  assert.equal(evalInContext(bundle.context, 'elements.platformCatalogDetails.style.display'), 'block');

  // Dimension separation: the job-result region is untouched by catalog render.
  assert.equal(evalInContext(bundle.context, 'elements.statusMessage.textContent'), '✓ Conversation downloaded!');
  assert.equal(evalInContext(bundle.context, 'elements.statusMessage.className'), 'success');
});

test('renderCatalogStatus: unhealthy catalog shows the limitation and hides details — never green', async () => {
  for (const reason of ['missing', 'malformed', 'invalid', 'stale']) {
    const { chrome } = makeChromeStub({ activeTab: null });
    const bundle = makeBundle(chrome, null, `
      elements.platformCatalogLine = { textContent: '' };
      elements.platformCatalogDetails = { style: {} };
      elements.platformCatalogNotes = { textContent: '' };
      currentState.platform = 'claude';
      currentState._catalog = { catalog: null, health: { healthy: false, reason: '${reason}' } };
    `);
    await evalInContext(bundle.context, 'renderCatalogStatus()');
    const line = evalInContext(bundle.context, 'elements.platformCatalogLine.textContent');
    assert.match(line, /hidden|unavailable|stale/i, `reason ${reason} must be surfaced`);
    assert.ok(!/observed working/i.test(line), `reason ${reason}: no support claim`);
    assert.equal(evalInContext(bundle.context, 'elements.platformCatalogDetails.style.display'), 'none', `reason ${reason}: notes hidden`);
    assert.equal(evalInContext(bundle.context, 'elements.platformCatalogNotes.textContent'), '');
  }
});

test('renderCatalogStatus: unsupported page says so without implying any platform shutdown', async () => {
  const { chrome } = makeChromeStub({ activeTab: null });
  const bundle = makeBundle(chrome, null, `
    elements.platformCatalogLine = { textContent: '' };
    elements.platformCatalogDetails = { style: {} };
    elements.platformCatalogNotes = { textContent: 'leftover' };
    currentState.platform = null;
    currentState._catalog = { catalog: null, health: { healthy: false, reason: 'missing' } };
  `);
  await evalInContext(bundle.context, 'renderCatalogStatus()');
  const line = evalInContext(bundle.context, 'elements.platformCatalogLine.textContent');
  assert.match(line, /No supported AI chat detected/);
  assert.match(line, /not a statement about any platform/);
  assert.equal(evalInContext(bundle.context, 'elements.platformCatalogDetails.style.display'), 'none');
  assert.equal(evalInContext(bundle.context, 'elements.platformCatalogNotes.textContent'), '');
});

test('renderCatalogStatus is a silent no-op when the region is absent (no crashes, no status overwrite)', async () => {
  const { chrome } = makeChromeStub({ activeTab: null });
  const bundle = makeBundle(chrome, null, `
    elements.statusMessage = { textContent: 'job result stays', className: 'error' };
  `);
  await evalInContext(bundle.context, 'renderCatalogStatus()');
  assert.equal(evalInContext(bundle.context, 'elements.statusMessage.textContent'), 'job result stays');
});

test('catalog render never overwrites a job error/success: showStatus then render stays', async () => {
  const { chrome, extraGlobals } = makeChromeStub({ activeTab: null, fetchMode: 'catalog' });
  const bundle = makeBundle(chrome, extraGlobals, `
    elements.platformCatalogLine = { textContent: '' };
    elements.platformCatalogDetails = { style: {} };
    elements.platformCatalogNotes = { textContent: '' };
    elements.statusMessage = { textContent: '', className: '' };
    currentState.platform = 'chatgpt';
  `);
  await evalInContext(bundle.context, `(
    async () => {
      showStatus('Export failed: boom', 'error');
      currentState._catalog = await loadPlatformCatalog();
    }
  )()`);
  await evalInContext(bundle.context, 'renderCatalogStatus()');
  assert.equal(evalInContext(bundle.context, 'elements.statusMessage.textContent'), 'Export failed: boom',
    'catalog health must never overwrite THIS JOB\'s result');
  const line = evalInContext(bundle.context, 'elements.platformCatalogLine.textContent');
  assert.match(line, /ChatGPT/);
  assert.match(line, /observed working/);
});

// ---------------------------------------------------------------------------
// 6. Wiring + docs/store text: synchronized with the catalog via tests
// ---------------------------------------------------------------------------

test('wiring: popup.html loads platform-catalog.js before popup.js', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'popup.html'), 'utf8');
  const catalogAt = html.indexOf('<script src="platform-catalog.js"></script>');
  const popupAt = html.indexOf('<script src="popup.js"></script>');
  const coreAt = html.indexOf('<script src="export-core.js"></script>');
  assert.ok(catalogAt !== -1, 'platform-catalog.js must be wired');
  assert.ok(coreAt !== -1 && coreAt < catalogAt, 'export-core.js stays before the catalog seam');
  assert.ok(popupAt > catalogAt, 'platform-catalog.js must load before popup.js');
});

test('wiring: package.sh ships the catalog seam and bundled JSON', () => {
  // REL-01 adaptation (intent unchanged): the seam and bundled data must ship
  // — the tracked inventory scripts/package-files.txt is the ZIP source of
  // truth, and package.sh must consume it (never a private copy of the list).
  const pkg = fs.readFileSync(path.join(REPO_ROOT, 'package.sh'), 'utf8');
  assert.ok(pkg.includes('scripts/package-files.txt'),
    'package.sh must consume the tracked packaging inventory');
  const inventory = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'package-files.txt'), 'utf8');
  const entries = inventory.split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  assert.ok(entries.includes('platform-catalog.js'), 'seam must ship');
  assert.ok(entries.includes('platform-catalog.json'), 'bundled data must ship');
  assert.ok(entries.some((e) => e.includes('scripts/')) === false, 'scripts/ must never ship');
});

test('wiring: baseline inventory requires the new runtime resources', () => {
  const inv = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'baseline-inventory.js'), 'utf8');
  assert.ok(inv.includes("'platform-catalog.js'"), 'inventory must track platform-catalog.js');
  assert.ok(inv.includes("'platform-catalog.json'"), 'inventory must track platform-catalog.json');
  assert.ok(inv.includes("require('../platform-catalog.js')"), 'inventory validates the real catalog via the real seam');
});

test('manifest: no universal-working slogan; preserves universal-extraction identity', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
  assert.ok(!/full thinking (&|and) reasoning/i.test(manifest.description), 'removed slogan must be gone');
  assert.match(manifest.description, /13 platform adapters/);
  assert.doesNotMatch(JSON.stringify(manifest), /replika|1637693156\.rsc\.cdn77\.org/i);
  assert.match(manifest.description, /dated coverage/i, 'honest coverage language present');
  assert.ok(manifest.description.length <= 132, 'store short-description limit');
  // Manifest schema stays fixed; scripting is the scoped reader-recovery addition.
  assert.equal(manifest.version, '1.0.7');
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['storage', 'downloads', 'activeTab', 'scripting', 'identity', 'sidePanel']);
});

const DOC_FILES = [
  'README.md',
  'STORE_LISTING.md',
  'TEST_INSTRUCTIONS.md'
];

test('docs/store text: no unqualified universal-working claims remain', () => {
  const banned = [
    /full thinking (&|and) reasoning/i,                       // old slogan
    /across all 14 (supported )?platforms/i,                  // universal claim
    /extraction across all (supported )?platforms/i,
    /works across 14 platforms/i,
    /extension works on:/i,                                   // TEST_INSTRUCTIONS phrasing
    /all 14 platforms\.?\s*unlimited/i,
    /\b14 platforms\. 7 formats\. full thinking/i,            // tagline
    /M365 integration support/i                               // Ember correction: catalog says M365 is
  ];                                                          // unverified / not inherited — never
                                                              // advertise it as present-tense support
  for (const file of DOC_FILES) {
    const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    for (const rx of banned) {
      assert.ok(!rx.test(text), `${file}: unqualified universal-working claim remains (${rx})`);
    }
  }
});
