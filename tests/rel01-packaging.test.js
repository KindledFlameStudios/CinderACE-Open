// rel01-packaging.test.js — focused tests for REL-01 containment packaging
// and evidence tooling. Zero-dependency (node:test); reads the REAL tracked
// inventory, REAL packaging scripts, REAL verifier module and REAL repo
// files — no frozen copies, no ZIP builds (the built artifact is verified by
// scripts/verify-package.js itself, not here).
//
// CLIENT AUTH RULE: the package must contain neither the retired shared
// API_SECRET identifier nor the X-API-Key authorization header.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const { REPO_ROOT } = require('./helpers/load-classic.js');
const verifier = require('../scripts/verify-package.js');

const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

// Parse the real inventory once (entries only — comments/blank lines ignored).
const INVENTORY_REL = 'scripts/package-files.txt';
const inventoryEntries = read(INVENTORY_REL).split(/\r?\n/)
  .map((l) => l.trim())
  .filter((l) => l.length > 0 && !l.startsWith('#'));

const backgroundSrc = read('background.js');

// ---------------------------------------------------------------------------
// Part A — packaging inventory integrity
// ---------------------------------------------------------------------------

test('REL-01: packaging inventory parses to unique, safe, relative POSIX entries', () => {
  const parsed = verifier.parseInventoryText(read(INVENTORY_REL));
  assert.deepEqual(parsed.errors, [], 'inventory must parse without errors');
  assert.ok(parsed.entries.length > 0, 'inventory must list files');
  const unique = new Set(parsed.entries);
  assert.equal(unique.size, parsed.entries.length, 'entries must be unique');
  for (const entry of parsed.entries) {
    assert.deepEqual(verifier.isSafeRelPath(entry), { ok: true, reason: null },
      `entry must be a safe relative POSIX path: ${entry}`);
  }
});

test('REL-01: every inventory entry exists on disk and is a regular file', () => {
  for (const entry of inventoryEntries) {
    const abs = path.join(REPO_ROOT, ...entry.split('/'));
    assert.ok(fs.existsSync(abs), `missing from repo: ${entry}`);
    assert.ok(fs.statSync(abs).isFile(), `not a regular file: ${entry}`);
  }
});

test('REL-01: every icon is listed explicitly (no broad directory entries)', () => {
  const required = [
    'icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png', 'icons/kfs-logo.png',
    ...['claude', 'chatgpt', 'gemini', 'grok', 'deepseek', 'perplexity', 'qwen',
      'copilot', 'kindroid', 'nomi', 'characterai', 'mistral', 'pi']
      .map((p) => `icons/platforms/${p}.png`)
  ];
  for (const icon of required) {
    assert.ok(inventoryEntries.includes(icon), `icon must be listed explicitly: ${icon}`);
  }
  for (const entry of inventoryEntries) {
    assert.ok(!entry.endsWith('/'), `no directory entries allowed: ${entry}`);
    assert.ok(!entry.includes('*'), `no globs allowed: ${entry}`);
  }
});

// ---------------------------------------------------------------------------
// Part B — closure: manifest resources and HTML references
// ---------------------------------------------------------------------------

test('REL-01: manifest closure — every manifest-referenced runtime resource ships', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const resources = verifier.manifestResources(manifest);
  assert.ok(resources.length > 0, 'manifest must reference resources');
  for (const res of resources) {
    assert.ok(inventoryEntries.includes(res),
      `manifest-referenced resource missing from inventory: ${res}`);
  }
  // Spot-check the load-bearing categories explicitly.
  for (const res of [
    'background.js', 'popup.html', 'settings.html',
    'media-fetch.js',
    'claude-scraper.js', 'chatgpt-scraper.js', 'gemini-scraper.js', 'grok-scraper.js',
    'deepseek-scraper.js', 'perplexity-scraper.js', 'perplexity-scroll-guard.js', 'qwen-scraper.js', 'copilot-scraper.js',
    'kindroid-scraper.js', 'nomi-scraper.js',
    'characterai-scraper.js', 'mistral-scraper.js', 'pi-scraper.js',
    'grok-fiber-extract.js', 'qwen-fiber-extract.js',
    'icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png'
  ]) {
    assert.ok(inventoryEntries.includes(res), `expected runtime resource must ship: ${res}`);
  }
});

test('REL-01: HTML closure — every local resource referenced by shipped pages ships', () => {
  for (const page of ['popup.html', 'settings.html']) {
    const refs = verifier.htmlLocalRefs(read(page));
    assert.ok(refs.length > 0, `${page} must reference local resources`);
    for (const ref of refs) {
      assert.ok(inventoryEntries.includes(ref),
        `${page} references resource missing from inventory: ${ref}`);
    }
  }
  // The platform/branding icons referenced by popup.html are covered.
  assert.ok(inventoryEntries.includes('icons/kfs-logo.png'), 'branding icon must ship');
  assert.ok(inventoryEntries.includes('icons/platforms/gemini.png'), 'platform icons must ship');
});

test('REL-01: every content bridge loads media-fetch.js first', () => {
  const manifest = JSON.parse(read('manifest.json'));
  for (const entry of manifest.content_scripts || []) {
    assert.equal(entry.js?.[0], 'media-fetch.js',
      'bounded media helper must load before ' + (entry.js || []).join(', '));
  }
});

test('REL-01: inventory contains no forbidden dev/test/docs/diagnostic content', () => {
  for (const entry of inventoryEntries) {
    const reason = verifier.forbiddenEntryReason(entry);
    assert.equal(reason, null, `inventory entry is forbidden (${reason}): ${entry}`);
  }
  const joined = inventoryEntries.join('\n');
  for (const banned of [
    'package.json', 'README.md', 'CONTAINMENT-NOTES.md', 'TEST_INSTRUCTIONS.md',
    'chatgpt-diagnostic.js', 'kindroid-diagnostic.js', 'kindroid-deep-diagnostic.js',
    'chatgpt-extract-test.js', 'kindroid-extract-test.js',
    'jszip', // handled below — vendored lib IS allowed; ensure name check not overbroad
    '.git', '.map', 'baseline-inventory.js', 'package.sh', 'package.ps1', 'verify-package.js'
  ]) {
    if (banned === 'jszip') continue; // vendored runtime lib is legitimately shipped
    assert.ok(!joined.includes(banned), `inventory must not include ${banned}`);
  }
});

// ---------------------------------------------------------------------------
// Part C — both packaging scripts are wired to the one inventory
// ---------------------------------------------------------------------------

test('REL-01: package.sh consumes the tracked inventory and fails closed on missing files', () => {
  const pkg = read('package.sh');
  assert.ok(pkg.includes(INVENTORY_REL), 'package.sh must consume scripts/package-files.txt');
  assert.ok(pkg.includes("set -euo pipefail"), 'package.sh must fail on errors');
  assert.ok(pkg.includes('FAIL: inventory entry does not exist'),
    'package.sh must fail on missing inventory files');
  assert.ok(pkg.includes('FAIL: duplicate inventory entry'), 'package.sh must reject duplicates');
  assert.ok(pkg.includes('FAIL: inventory entry must not contain'), 'package.sh must reject unsafe paths');
  assert.ok(pkg.includes('dist/'), 'package.sh must write into the ignored dist/ directory');
  // Review-only labels (never a submission checklist).
  assert.ok(pkg.includes('REVIEW-ONLY'), 'package.sh must label the artifact review-only');
  assert.ok(pkg.includes('CWS dashboard unpublished-version check: PENDING'),
    'package.sh must record the pending dashboard version check');
  assert.ok(pkg.includes('BLOCKED'), 'package.sh must record release status BLOCKED');
  assert.ok(!pkg.includes('webstore/devconsole'), 'package.sh must not carry store submission instructions');
  assert.ok(!pkg.toLowerCase().includes('submit for review'), 'package.sh must not instruct submission');
});

test('REL-01: package.ps1 consumes the same inventory, fails closed, uses forward-slash entries', () => {
  const ps1 = read('scripts/package.ps1');
  assert.ok(ps1.includes(INVENTORY_REL), 'package.ps1 must consume scripts/package-files.txt');
  assert.ok(ps1.includes('Test-Path $entry -PathType Leaf'),
    'package.ps1 must fail on missing inventory files');
  assert.ok(ps1.includes("duplicate inventory entry"), 'package.ps1 must reject duplicates');
  assert.ok(ps1.includes(".Replace('\\', '/')"),
    'package.ps1 must enforce forward-slash ZIP entry names');
  assert.ok(ps1.includes('[System.IO.Compression.ZipFile]'),
    'package.ps1 must use built-in .NET compression (zero dependencies)');
  assert.ok(ps1.includes('"dist"'), 'package.ps1 must write into the ignored dist/ directory');
  assert.ok(ps1.includes('REVIEW-ONLY'), 'package.ps1 must label the artifact review-only');
  assert.ok(ps1.includes('CWS dashboard unpublished-version check: PENDING'),
    'package.ps1 must record the pending dashboard version check');
  assert.ok(ps1.includes('BLOCKED'), 'package.ps1 must record release status BLOCKED');
  assert.ok(!ps1.includes('webstore/devconsole'), 'package.ps1 must not carry submission instructions');
});

test('REL-01: packaging tooling never ships itself and both scripts share one list', () => {
  const joined = inventoryEntries.join('\n');
  for (const self of ['package.sh', 'package.ps1', 'verify-package.js', 'baseline-inventory.js']) {
    assert.ok(!joined.includes(self), `tooling must not ship: ${self}`);
  }
  assert.equal(
    read('package.sh').includes(INVENTORY_REL),
    read('scripts/package.ps1').includes(INVENTORY_REL),
    'both packaging entry points must reference the same inventory file'
  );
});

// ---------------------------------------------------------------------------
// Part D — verifier pure helpers
// ---------------------------------------------------------------------------

test('REL-01: verifier path safety rejects traversal, absolute, backslash, drive, dash', () => {
  const bad = [
    '../escape.js', 'a/../../escape.js', '/absolute.png', 'C:/x.png', 'c:\\x.png',
    'a\\b.png', 'has space.png', '-flag.png', 'dir/', '', '.', 'a//b.png'
  ];
  for (const p of bad) {
    assert.equal(verifier.isSafeRelPath(p).ok, false, `must reject: ${JSON.stringify(p)}`);
  }
  for (const p of ['manifest.json', 'icons/icon16.png', 'platform-catalog.json']) {
    assert.equal(verifier.isSafeRelPath(p).ok, true, `must accept: ${p}`);
  }
});

test('REL-01: verifier forbidden-entry detection catches dev/diagnostic/git/evidence names', () => {
  const forbidden = [
    'tests/foo.test.js', 'scripts/verify-package.js', 'README.md', 'docs/x.md',
    'sourcemap.js.map', 'chatgpt-diagnostic.js', 'kindroid-extract-test.js',
    'dist/foo.zip', 'foo.zip.evidence.json', 'foo.zip.build.json', 'x.build.json',
    '.git/config', '.DS_Store',
    'package.json', 'debug.log', 'package.sh', '.env', '.env.local'
  ];
  for (const p of forbidden) {
    assert.ok(verifier.forbiddenEntryReason(p) !== null, `must be forbidden: ${p}`);
  }
  for (const p of ['manifest.json', 'background.js', 'jszip.min.js', 'icons/icon16.png']) {
    assert.equal(verifier.forbiddenEntryReason(p), null, `must be allowed: ${p}`);
  }
});

test('REL-01: verifier helper-load-order check flags a broken order', () => {
  const popupOrder = [
    'jszip.min.js', 'export-themes.js', 'media-fetch.js', 'notion-auth.js', 'notion-export.js', 'gdrive-auth.js',
    'gdrive-export.js', 'dropbox-auth.js', 'dropbox-export.js', 'html-safe.js',
    'export-core.js', 'platform-catalog.js', 'popup.js'
  ];
  const toHtml = (order) => order.map((s) => `<script src="${s}"></script>`).join('\n');
  const pages = {
    'popup.html': toHtml(popupOrder),
    'settings.html': toHtml(['settings.js']),
    'popup.js': ["loadExtensionScript('pdf-lib.min.js')", "loadExtensionScript('fontkit.min.js')",
      "loadExtensionScript('pdf-export.js')"].join('\n')
  };
  assert.deepEqual(verifier.helperLoadOrderFindings(pages), [],
    'the real load order must produce no findings');

  const broken = { ...pages };
  broken['popup.html'] = pages['popup.html'].replace(
    '<script src="html-safe.js"></script>\n', '');
  const findings = verifier.helperLoadOrderFindings(broken);
  assert.ok(findings.some((f) => f.includes('popup.html') && f.includes('html-safe.js')),
    'missing helper must be flagged');
  assert.ok(verifier.helperLoadOrderFindings({}).length > 0,
    'missing page must be flagged');
  // Reordered startup scripts must also be flagged.
  const swapped = { ...pages };
  swapped['popup.html'] = toHtml(['html-safe.js', ...popupOrder.filter((p) => p !== 'html-safe.js')]);
  assert.ok(verifier.helperLoadOrderFindings(swapped).some((f) => f.includes('popup.html')),
    'out-of-order startup scripts must be flagged');

  const eagerPdf = { ...pages, 'popup.html': pages['popup.html'] + '<script src="pdf-lib.min.js"></script>' };
  assert.ok(verifier.helperLoadOrderFindings(eagerPdf).some((f) => f.includes('pdf-lib.min.js') && f.includes('lazily')),
    'large PDF runtime scripts must remain deferred');
  const missingLazyResource = { ...pages, 'popup.js': "loadExtensionScript('pdf-lib.min.js')" };
  assert.ok(verifier.helperLoadOrderFindings(missingLazyResource).some((f) => f.includes('fontkit.min.js')),
    'all deferred runtime resources must still be referenced by popup.js');
});

// Minimal in-memory ZIP builder (store + deflate) to unit-test the reader.
function buildZipBuffer(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const u16 = (v) => [v & 0xFF, (v >>> 8) & 0xFF];
  const u32 = (v) => [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF];
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = verifier.crc32(e.content);
    const stored = e.method === 8 ? zlib.deflateRawSync(e.content) : e.content;
    const local = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from(u16(20)), Buffer.from(u16(0)), Buffer.from(u16(e.method)),
      Buffer.from(u16(0)), Buffer.from(u16(0)),
      Buffer.from(u32(crc)), Buffer.from(u32(stored.length)), Buffer.from(u32(e.content.length)),
      Buffer.from(u16(nameBuf.length)), Buffer.from(u16(0)),
      nameBuf
    ]);
    chunks.push(local, stored);
    central.push({
      name: e.name, method: e.method, crc, compSize: stored.length,
      uncompSize: e.content.length, offset
    });
    offset += local.length + stored.length;
  }
  const cdStart = offset;
  for (const c of central) {
    const nameBuf = Buffer.from(c.name, 'utf8');
    chunks.push(Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x01, 0x02]),
      Buffer.from(u16(20)), Buffer.from(u16(20)), Buffer.from(u16(0)), Buffer.from(u16(c.method)),
      Buffer.from(u16(0)), Buffer.from(u16(0)),
      Buffer.from(u32(c.crc)), Buffer.from(u32(c.compSize)), Buffer.from(u32(c.uncompSize)),
      Buffer.from(u16(nameBuf.length)), Buffer.from(u16(0)), Buffer.from(u16(0)),
      Buffer.from(u16(0)), Buffer.from(u16(0)), Buffer.from(u32(0)), Buffer.from(u32(c.offset)),
      nameBuf
    ]));
  }
  const cdSize = chunks.reduce((n, ch) => n + ch.length, 0) - cdStart;
  chunks.push(Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x05, 0x06]),
    Buffer.from(u16(0)), Buffer.from(u16(0)),
    Buffer.from(u16(central.length)), Buffer.from(u16(central.length)),
    Buffer.from(u32(cdSize)), Buffer.from(u32(cdStart)), Buffer.from(u16(0))
  ]));
  return Buffer.concat(chunks);
}

test('REL-01: verifier ZIP reader handles store+deflate entries and validates CRC-32', () => {
  const payload = Buffer.from('cinderace containment candidate entry content. '.repeat(20));
  const zip = buildZipBuffer([
    { name: 'manifest.json', method: 0, content: Buffer.from('{"version":"1.0.5"}') },
    { name: 'blob.bin', method: 8, content: payload }
  ]);
  const parsed = verifier.readZip(zip);
  assert.deepEqual(parsed.errors, [], 'well-formed zip must parse without errors');
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].name, 'manifest.json');
  assert.equal(parsed.entries[0].content.toString(), '{"version":"1.0.5"}');
  assert.equal(parsed.entries[1].name, 'blob.bin');
  assert.ok(parsed.entries[1].content.equals(payload), 'deflate entry must round-trip');
  assert.ok(parsed.entries[0].crcOk && parsed.entries[1].crcOk, 'CRC-32 must validate');

  // Corrupt content → CRC mismatch must be detectable.
  const corrupt = Buffer.from(zip);
  corrupt[corrupt.indexOf(Buffer.from('{"version"'))] ^= 0xFF;
  const parsedCorrupt = verifier.readZip(corrupt);
  assert.equal(parsedCorrupt.entries[0].crcOk, false, 'flipped byte must fail CRC');

  // Garbage → clear failure, no crash.
  assert.ok(verifier.readZip(Buffer.from('not a zip at all')).errors.length > 0);
});

// ---------------------------------------------------------------------------
// Part E — retired shared-client-auth absence
// ---------------------------------------------------------------------------

test('REL-01: retired API_SECRET and X-API-Key markers are absent from the package inventory', () => {
  for (const entry of inventoryEntries) {
    const content = read(entry);
    assert.ok(!content.includes('API_SECRET'), `retired shared API key marker must be absent: ${entry}`);
    assert.ok(!content.includes('X-API-Key'), `retired shared auth header must be absent: ${entry}`);
  }
  assert.doesNotMatch(backgroundSrc, /API_SECRET|X-API-Key/);
});

test('REL-01: verifier reports auth-marker names/counts without echoing source lines', () => {
  const synthetic = [
    { name: 'background.js', content: Buffer.from("const API_SECRET = 'whatever';\nuse(API_SECRET);") },
    { name: 'popup.js', content: Buffer.from('clean runtime code') }
  ];
  const scan = verifier.scanCredential(synthetic);
  assert.deepEqual(scan.filesContaining, ['background.js']);
  assert.equal(scan.referenceCounts['background.js'], 2);
  assert.equal(scan.identifier, 'API_SECRET');
  // The scan result carries names/counts, never content.
  const dumped = JSON.stringify(scan);
  assert.ok(!dumped.includes('whatever'), 'scan output must never echo matched content');
  assert.ok(!dumped.includes('use(API_SECRET)'), 'scan output must never echo matched lines');
});

test('REL-01: verifier can detect the retired key marker and auth header independently', () => {
  const synthetic = [
    { name: 'background.js', content: Buffer.from("const API_SECRET = 'synthetic';") },
    { name: 'popup.js', content: Buffer.from("headers: { 'X-API-Key': value }") }
  ];
  assert.deepEqual(verifier.scanCredential(synthetic).filesContaining, ['background.js']);
  assert.deepEqual(verifier.scanCredential(synthetic, 'X-API-Key').filesContaining, ['popup.js']);
});

// ---------------------------------------------------------------------------
// Part G — release baseline and blocked-gate evidence
// ---------------------------------------------------------------------------

test('REL-01: evidence records the version baseline and leaves release BLOCKED', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const catalogSeam = require('../platform-catalog.js');
  const catalogJson = JSON.parse(read('platform-catalog.json'));
  const releaseBaseline = JSON.parse(read('release-baseline.json'));
  const validation = catalogSeam.validateCatalog(catalogJson, new Date());
  assert.ok(validation.ok, 'bundled catalog must validate (precondition for evidence)');

  const evidence = verifier.buildEvidence(
    { file: 'test.zip', sha256: '0'.repeat(64), bytes: 1, fileCount: 1, entryList: ['manifest.json'] },
    { entries: ['manifest.json'], errors: [] },
    {
      ok: true, findings: [],
      credential: { identifier: 'API_SECRET', filesContaining: [], referenceCounts: {},
        legacyHeaderIdentifier: 'X-API-Key', legacyHeaderFilesContaining: [], legacyHeaderReferenceCounts: {} },
      summary: { inventoryEntries: 1, zipEntries: 1, missingEntries: [], extraEntries: [], allEntryBytesMatchSource: true }
    },
    {
      now: new Date('2026-09-11T00:00:00Z'), manifest,
      catalog: {
        schemaVersion: catalogJson.schemaVersion, catalogVersion: catalogJson.catalogVersion,
        updatedAt: catalogJson.updatedAt, staleAfterDays: catalogJson.staleAfterDays, validated: true
      },
      releaseBaseline,
      git: { branch: 'fix/ace-containment', commit: 'a'.repeat(40), commitShort: 'abc1234',
        worktreeDirty: true, uncommittedFiles: ['M tests/x'] }
    }
  );

  assert.equal(evidence.releaseStatus, 'BLOCKED');
  assert.match(evidence.limitations.storeVersionEquivalence, /^NOT REQUIRED/);
  assert.equal(evidence.versionResolution.knownPublicVersion, releaseBaseline.publicVersion);
  assert.equal(evidence.versionResolution.storeItemId, releaseBaseline.storeItemId);
  assert.equal(evidence.versionResolution.publishedCrxSha256, null);
  assert.equal(evidence.versionResolution.candidateVersionHigherThanPublic, true);
  assert.equal(evidence.versionResolution.dashboardDraftCheck, 'pending');
  assert.match(evidence.versionResolution.manifestVersionResolution, /confirm the dashboard/);
  assert.ok(evidence.releaseBlockers.some((b) => /CWS dashboard unpublished-version check is pending/.test(b)),
    'the unpublished-draft check must stay a release blocker until the owner confirms it');
  assert.match(evidence.limitations.installedExtensionChecks, /^NOT TESTED/);
  assert.match(evidence.limitations.realOauthChecks, /^NOT TESTED/);
  assert.match(evidence.limitations.liveProviderChecks, /^NOT TESTED/);
  assert.match(evidence.candidateLabel, /release candidate.*package verified.*owner Store checks pending/);
  assert.ok(evidence.releaseBlockers.some((b) => /owner CWS listing\/version, artwork, and submission checks remain pending/.test(b)),
    'Store owner checks must remain a release blocker');
  // Catalog versions + refresh reminder are recorded.
  assert.equal(evidence.catalog.schemaVersion, catalogJson.schemaVersion);
  assert.equal(evidence.catalog.catalogVersion, catalogJson.catalogVersion);
  assert.match(evidence.catalog.refreshReminder, /refresh/i);
  assert.ok(evidence.catalog.refreshReminder.includes(String(catalogJson.staleAfterDays)));
  // Artifact provenance recorded.
  assert.equal(evidence.artifact.sha256, '0'.repeat(64));
  assert.equal(evidence.source.branch, 'fix/ace-containment');
  assert.equal(evidence.manifest.version, '1.0.7');
  assert.deepEqual(evidence.credentialContainment.filesContaining, []);
  assert.deepEqual(evidence.credentialContainment.legacyHeaderFilesContaining, []);
});

test('REL-01: catalog refresh reminder exists in the evidence path and baseline tooling', () => {
  const verifierSrc = read('scripts/verify-package.js');
  assert.ok(/refreshReminder/.test(verifierSrc),
    'verifier must generate a catalog refresh reminder');
  assert.ok(/staleAfterDays/.test(verifierSrc),
    'verifier must record the stale horizon');
});

// ---------------------------------------------------------------------------
// Part H — review corrections: derived categories, provenance binding,
// evidence-write gating
// ---------------------------------------------------------------------------

// Synthetic evidence-input builder (no filesystem writes).
function makeEvidence(checks) {
  const manifest = JSON.parse(read('manifest.json'));
  return verifier.buildEvidence(
    { file: 'test.zip', sha256: '0'.repeat(64), bytes: 1, fileCount: 1, entryList: [] },
    { entries: [], errors: [] },
    checks,
    {
      now: new Date('2026-09-11T00:00:00Z'), manifest,
      catalog: { schemaVersion: '1.0', catalogVersion: 1, updatedAt: '2026-09-10', staleAfterDays: 90, validated: true },
      git: { branch: 'fix/ace-containment', commit: 'a'.repeat(40), commitShort: 'abc1234',
        worktreeDirty: false, uncommittedFiles: [] },
      packager: { packager: 'scripts/package.ps1', binding: 'sidecar', sidecar: 'test.zip.build.json', bound: true, reason: null }
    }
  );
}

function emptyCategoryFindings() {
  const map = {};
  for (const cat of verifier.CHECK_CATEGORIES) map[cat] = [];
  return map;
}

test('REL-01: failed synthetic verification cannot emit all-true categories', () => {
  const allCats = verifier.CHECK_CATEGORIES;
  const credential = { identifier: 'API_SECRET', filesContaining: [], referenceCounts: {},
    legacyHeaderIdentifier: 'X-API-Key', legacyHeaderFilesContaining: [], legacyHeaderReferenceCounts: {} };

  // (a) failed result, no structured findings at all → every category false.
  const evNoStructure = makeEvidence({ ok: false, findings: ['boom'], credential, summary: {} });
  assert.equal(evNoStructure.verificationStatus, 'FAIL');
  for (const cat of allCats) {
    assert.equal(evNoStructure.checkCategories[cat], false,
      `a failed result must not claim category ${cat}`);
  }
  assert.ok(!Object.values(evNoStructure.checkCategories).every(Boolean),
    'all-true categories are structurally impossible on a failed result');

  // (b) failed result even WITH an all-empty structured map → all false.
  const evFailStructured = makeEvidence({ ok: false, findings: ['boom'], categoryFindings: emptyCategoryFindings(), credential, summary: {} });
  for (const cat of allCats) {
    assert.equal(evFailStructured.checkCategories[cat], false,
      `empty buckets on a failed result must still not claim ${cat}`);
  }

  // (c) passing result with structured, genuinely-empty buckets → all true.
  const evPass = makeEvidence({ ok: true, findings: [], categoryFindings: emptyCategoryFindings(), credential, summary: {} });
  assert.equal(evPass.verificationStatus, 'PASS');
  for (const cat of allCats) {
    assert.equal(evPass.checkCategories[cat], true,
      `a passed, structured result may claim ${cat}`);
  }

  // (d) derived, not hardcoded: one non-empty bucket on a passing result
  // makes exactly that category false while the others stay true.
  const partial = emptyCategoryFindings();
  partial.crc32Valid = ['zip entry CRC-32 mismatch: x'];
  const evPartial = makeEvidence({ ok: true, findings: [...partial.crc32Valid], categoryFindings: partial, credential, summary: {} });
  assert.equal(evPartial.checkCategories.crc32Valid, false, 'non-empty bucket must be false');
  for (const cat of allCats) {
    if (cat !== 'crc32Valid') assert.equal(evPartial.checkCategories[cat], true);
  }

  // (e) a claimed-true result with NO structured map still cannot claim truth
  // (structure is required evidence, not optional decoration).
  const evUnstructured = makeEvidence({ ok: true, findings: [], credential, summary: {} });
  for (const cat of allCats) {
    assert.equal(evUnstructured.checkCategories[cat], false,
      `unstructured result must not claim ${cat}`);
  }
});

test('REL-01: build metadata sidecar binds packager provenance to the exact artifact', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cinderace-meta-'));
  const prevEnv = process.env.CINDERACE_PACKAGER;
  delete process.env.CINDERACE_PACKAGER;
  try {
    const zipBuf = Buffer.from('artifact-bytes-for-binding');
    const zipPath = path.join(dir, 'cinderace-v1.0.5-review-only-containment-candidate-744e342.zip');
    fs.writeFileSync(zipPath, zipBuf);
    const good = {
      buildMetadataSchema: 'cinderace-build-metadata/v1',
      artifact: path.basename(zipPath),
      artifactSha256: verifier.sha256Hex(zipBuf),
      artifactBytes: zipBuf.length,
      packager: 'scripts/package.ps1',
      builtAt: '2026-09-11T00:00:00Z',
      manifestVersion: '1.0.5',
      commitShort: '744e342'
    };

    // No sidecar, no env → unspecified.
    let meta = verifier.readBuildMetadata(zipPath, zipBuf);
    assert.equal(meta.binding, 'unspecified');
    assert.equal(meta.packager, null);

    // Correct sidecar → bound to the exact artifact and packager.
    fs.writeFileSync(`${zipPath}.build.json`, JSON.stringify(good));
    meta = verifier.readBuildMetadata(zipPath, zipBuf);
    assert.equal(meta.bound, true, 'sidecar must bind when filename+hash+bytes match');
    assert.equal(meta.packager, 'scripts/package.ps1', 'packager must be recorded exactly');
    assert.equal(meta.binding, 'sidecar');

    // A sidecar whose hash does not match this artifact must NOT bind — and a
    // lingering same-session env var must not paper over the mismatch.
    fs.writeFileSync(`${zipPath}.build.json`, JSON.stringify({ ...good, artifactSha256: '0'.repeat(64) }));
    process.env.CINDERACE_PACKAGER = 'scripts/package.ps1';
    meta = verifier.readBuildMetadata(zipPath, zipBuf);
    assert.equal(meta.bound, false, 'hash mismatch must break the binding');
    assert.equal(meta.binding, 'unspecified', 'unbound sidecar must not fall back to env');
    assert.equal(meta.packager, null);

    // A sidecar naming a DIFFERENT artifact must not bind either.
    fs.writeFileSync(`${zipPath}.build.json`, JSON.stringify({ ...good, artifact: 'some-other.zip' }));
    meta = verifier.readBuildMetadata(zipPath, zipBuf);
    assert.equal(meta.bound, false, 'filename mismatch must break the binding');
    assert.equal(meta.binding, 'unspecified');

    // Wrong byte size must break the binding too.
    fs.writeFileSync(`${zipPath}.build.json`, JSON.stringify({ ...good, artifactBytes: zipBuf.length + 1 }));
    meta = verifier.readBuildMetadata(zipPath, zipBuf);
    assert.equal(meta.bound, false, 'byte-size mismatch must break the binding');

    // No sidecar + env var (same-session fallback) → environment binding.
    fs.rmSync(`${zipPath}.build.json`);
    meta = verifier.readBuildMetadata(zipPath, zipBuf);
    assert.equal(meta.binding, 'environment');
    assert.equal(meta.packager, 'scripts/package.ps1');
    delete process.env.CINDERACE_PACKAGER;
  } finally {
    if (prevEnv === undefined) delete process.env.CINDERACE_PACKAGER;
    else process.env.CINDERACE_PACKAGER = prevEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('REL-01: evidence records the packager binding, never bare env as durable truth', () => {
  const checks = { ok: true, findings: [], categoryFindings: emptyCategoryFindings(),
    credential: { identifier: 'API_SECRET', filesContaining: [], referenceCounts: {},
      legacyHeaderIdentifier: 'X-API-Key', legacyHeaderFilesContaining: [], legacyHeaderReferenceCounts: {} },
    summary: {} };
  const bound = makeEvidence(checks); // makeEvidence supplies a bound sidecar packager
  assert.equal(bound.source.packager, 'scripts/package.ps1');
  assert.equal(bound.source.packagerBinding, 'sidecar');
  assert.equal(bound.source.buildMetadataBound, true);
  assert.match(bound.source.packagerProvenance, /bound to this exact artifact/);
});

test('REL-01: evidence writing is gated on PASS (CLI writes nothing on failure)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cinderace-gate-'));
  try {
    // A zip that cannot pass: a single bogus entry (fails the exact-set check).
    const bad = buildZipBuffer([{ name: 'manifest.json', method: 0, content: Buffer.from('{}') }]);
    const zipPath = path.join(dir, 'cinderace-v1.0.5-review-only-containment-candidate-744e342.zip');
    fs.writeFileSync(zipPath, bad);
    let exitedNonZero = false;
    try {
      execFileSync(process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'verify-package.js'), zipPath, '--write-evidence'],
        { cwd: REPO_ROOT, stdio: 'ignore' });
    } catch {
      exitedNonZero = true;
    }
    assert.ok(exitedNonZero, 'failed verification must exit non-zero');
    assert.ok(!fs.existsSync(`${zipPath}.evidence.json`),
      'a FAIL result must never write an evidence file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('REL-01: both packaging scripts write build-metadata sidecars that identify themselves', () => {
  const cases = [
    ['package.sh', 'scripts/package.sh', /"packager":\s*"scripts\/package\.sh"/],
    ['scripts/package.ps1', 'scripts/package.ps1', /packager\s*=\s*'scripts\/package\.ps1'/]
  ];
  for (const [script, packager, packagerRx] of cases) {
    const src = read(script);
    assert.ok(src.includes('.build.json'), `${script} must write a build-metadata sidecar`);
    assert.ok(src.includes('cinderace-build-metadata/v1'), `${script} must use the sidecar schema`);
    assert.match(src, packagerRx, `${script} must identify itself as ${packager}`);
    assert.ok(src.includes('artifactSha256'), `${script} must bind the sidecar to the artifact SHA-256`);
    assert.ok(src.includes('artifactBytes'), `${script} must bind the sidecar to the artifact byte size`);
  }
  // The verifier consumes the sidecar with exact-artifact binding.
  const vsrc = read('scripts/verify-package.js');
  assert.ok(vsrc.includes('cinderace-build-metadata/v1'), 'verifier must understand the sidecar schema');
  assert.match(vsrc, /artifactSha256 !== sha256Hex\(zipBuf\)/, 'verifier must bind by SHA-256');
  assert.match(vsrc, /artifact !== path\.basename\(zipPath\)/, 'verifier must bind by exact filename');
});
