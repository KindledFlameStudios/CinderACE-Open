// baseline-inventory.js — Founder-readable containment baseline (zero deps).
//
// Records branch/HEAD, manifest version, tracked runtime resource inventory,
// shared-helper/packaging wiring, and the explicit verification gaps
// (store artifact equivalence remains UNVERIFIED). Read-only: never prints
// background.js contents; its payment/auth code is outside this containment
// slice and its credential is never printed by this script.
// Node-only; never part of the store package.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// ACE-03: the catalog seam is Node-compatible, so the inventory can execute
// the real validator against the real bundled JSON (never a frozen copy).
const catalogSeam = require('../platform-catalog.js');

const REPO_ROOT = path.resolve(__dirname, '..');

const RUNTIME_SOURCES = ['popup.js', 'pdf-export.js', 'export-themes.js', 'media-fetch.js', 'pdf-lib.min.js', 'fontkit.min.js'];
const FORMATTER_SOURCES = ['popup.js'];
const HTML_PAGES = ['popup.html'];

function git(args) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return '(git unavailable)';
  }
}

function read(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function check() {
  const findings = [];

  // 1. Shared helper must exist and must export the tested surface.
  const helper = read('html-safe.js');
  for (const expected of [
    'function escapeHtml(value)',
    'function safeMediaUrl(url)',
    'module.exports = api;',
    'root.CinderACESafe = api;'
  ]) {
    if (!helper.includes(expected)) {
      findings.push(`html-safe.js: missing ${JSON.stringify(expected)}`);
    }
  }
  if (helper.includes('const escapeHtml = (text) => text')) {
    findings.push('html-safe.js: must escape &, <, >, both quote styles — one-liner regex copy replaced');
  }

  const themes = read('export-themes.js');
  for (const expected of [
    'root.CinderACEExportThemes = api;',
    'resolveExportTheme',
    'Object.freeze(value)',
    "default: light",
    "dark: dark",
    "platform: platformThemes",
    "cinderace: cinderace"
  ]) {
    if (!themes.includes(expected)) findings.push(`export-themes.js: missing ${JSON.stringify(expected)}`);
  }

  // 2. No stale local regex/escapeHtml copies in formatter sources.
  for (const file of FORMATTER_SOURCES) {
    const src = read(file);
    if (src.includes('const escapeHtml = (text) => text')) {
      findings.push(`${file}: stale one-liner regex copy must be replaced (helper delegates)`);
    }
    if (src.includes('const escapeHtml = (text) => {')) {
      findings.push(`${file}: stale local escapeHtml body must be replaced (helper delegates)`);
    }
    if (!src.includes('escapeHtml(')) {
      findings.push(`${file}: expected escapeHtml usage (formatters)`);
    }
  }

  // 3. No remote font imports in runtime sources or HTML pages.
  for (const file of [...RUNTIME_SOURCES, ...HTML_PAGES]) {
    const src = read(file);
    if (src.includes('@import')) {
      findings.push(`${file}: @import (remote font fetch) must be removed from generated views`);
    }
    if (src.includes('fonts.googleapis') || src.includes('fonts.gstatic')) {
      findings.push(`${file}: remote font host must be removed from generated views`);
    }
  }

  // 4. Shared helper load order in popup.html. Heavy PDF/font scripts are
  // loaded by popup.js only when an export path needs them.
  for (const page of HTML_PAGES) {
    const src = read(page);
    const helperAt = src.indexOf('<script src="html-safe.js"></script>');
    if (helperAt === -1) {
      findings.push(`${page}: html-safe.js must be wired as a script tag`);
    }
  }

  // 4b. ACE-02: export-core.js must be wired before popup.js in popup.html.
  const popupHtml = read('popup.html');
  const coreTagAt = popupHtml.indexOf('<script src="export-core.js"></script>');
  const popupTagAt = popupHtml.indexOf('<script src="popup.js"></script>');
  if (coreTagAt === -1 || popupTagAt === -1 || coreTagAt > popupTagAt) {
    findings.push('popup.html: export-core.js must be wired before popup.js (ACE-02)');
  }

  // 4c. ACE-05: PDF/font scripts are deferred from popup.html, but each
  // remains a required packaged resource and must be referenced by popup.js.
  const popupScript = read('popup.js');
  for (const resource of ['pdf-lib.min.js', 'fontkit.min.js', 'pdf-export.js']) {
    if (popupHtml.includes(`<script src="${resource}"></script>`)) {
      findings.push(`popup.html: ${resource} must be lazy-loaded to keep startup non-blocking`);
    }
    if (!popupScript.includes(`'${resource}'`)) {
      findings.push(`popup.js: lazy PDF resource reference missing: ${resource}`);
    }
  }

  // 4e. ACE-03: platform-catalog.js must be wired in popup.html before
  // popup.js (the catalog status region and fail-safe loader use it).
  const catalogTagAt = popupHtml.indexOf('<script src="platform-catalog.js"></script>');
  if (catalogTagAt === -1 || catalogTagAt > popupTagAt) {
    findings.push('popup.html: platform-catalog.js must be wired before popup.js (ACE-03)');
  }

  // 4d. ACE-05: the retired print-preview system has no runtime references.
  for (const file of [...RUNTIME_SOURCES, ...HTML_PAGES]) {
    const src = read(file).toLowerCase();
    for (const stale of ['pdf-print', 'pdfjob_', 'pdfexportdata', 'window.print']) {
      if (src.includes(stale)) findings.push(`${file}: retired PDF preview reference remains: ${stale}`);
    }
  }

  // 4f. JavaScript source-map closure: a shipped JS file may reference a map
  // only when the map is present beside it. Vendored pdf-lib is required to
  // have its missing-map trailer stripped before packaging.
  for (const file of RUNTIME_SOURCES) {
    const source = read(file);
    const mapMatch = source.match(/(?:\/\/[#@]\s*sourceMappingURL=|\/\*[#@]\s*sourceMappingURL=)([^*\r\n]+?)(?:\*\/)?\s*$/m);
    if (!mapMatch) continue;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), mapMatch[1].trim()));
    if (!fs.existsSync(path.join(REPO_ROOT, ...target.split('/')))) {
      findings.push(`${file}: JavaScript source-map reference is not closed: ${target}`);
    }
  }

  // 5. REL-01: packaging is driven by the tracked inventory
  //    scripts/package-files.txt (single source of truth for package.sh and
  //    scripts/package.ps1). Every listed file must exist; the helper-required
  //    runtime files must be listed; scripts/ must never appear as an entry.
  const inventoryRel = path.join('scripts', 'package-files.txt');
  let inventoryLines = [];
  try {
    inventoryLines = read(inventoryRel).split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));
  } catch {
    findings.push(`${inventoryRel}: packaging inventory is missing`);
  }
  const invSet = new Set(inventoryLines);
  for (const entry of inventoryLines) {
    if (entry.includes('\\') || entry.startsWith('/') || entry.split('/').includes('..')) {
      findings.push(`${inventoryRel}: unsafe entry (must be relative POSIX): ${entry}`);
    }
    if (entry.includes('scripts/')) {
      findings.push(`${inventoryRel}: scripts/ must never ship (store publish ban)`);
    }
    try {
      if (!fs.statSync(path.join(REPO_ROOT, ...entry.split('/'))).isFile()) {
        findings.push(`${inventoryRel}: entry is not a file: ${entry}`);
      }
    } catch {
      findings.push(`${inventoryRel}: entry does not exist: ${entry}`);
    }
  }
  for (const required of ['html-safe.js', 'export-core.js', 'media-fetch.js', 'export-themes.js', 'pdf-lib.min.js', 'pdf-lib.LICENSE.md', 'fontkit.min.js', 'fontkit.LICENSE.txt', 'fonts/NotoSans-wdth-wght.ttf', 'fonts/NotoSans.OFL.txt', 'fonts/NotoSansSymbols-wght.ttf', 'fonts/NotoSansSymbols.OFL.txt', 'fonts/NotoSansSymbols2-Regular.ttf', 'fonts/NotoSansSymbols2.OFL.txt', 'fonts/NotoSansMono-wdth-wght.ttf', 'fonts/NotoSansMono.OFL.txt', 'fonts/NotoEmoji-wght.ttf', 'fonts/NotoEmoji.OFL.txt', 'pdf-export.js', 'platform-catalog.js', 'platform-catalog.json']) {
    if (!invSet.has(required)) {
      findings.push(`${inventoryRel}: zip inventory cannot omit ${required}`);
    }
  }
  for (const script of ['package.sh', 'scripts/package.ps1']) {
    const src = read(script);
    if (!src.includes(inventoryRel.split('\\').join('/'))) {
      findings.push(`${script}: must consume the tracked packaging inventory (${inventoryRel})`);
    }
  }

  // 6. No scripts/ anywhere in HTML pages (defense in depth).
  for (const page of HTML_PAGES) {
    if (read(page).includes('scripts/')) {
      findings.push(`${page}: scripts/ must never ship (store publish ban)`);
    }
  }

  // 7. ACE-03: catalog seam surface + bundled JSON validate against the REAL
  // runtime validator, and no store-visible text carries the removed
  // universal-working slogan.
  const seam = read('platform-catalog.js');
  for (const expected of [
    'root.CinderACECatalog = api;',
    'module.exports = api;',
    'function validateCatalog',
    'function getCatalogHealth',
    'function parseAndValidate'
  ]) {
    if (!seam.includes(expected)) {
      findings.push(`platform-catalog.js: missing ${JSON.stringify(expected)}`);
    }
  }

  let catalogJson = null;
  try {
    catalogJson = JSON.parse(read('platform-catalog.json'));
  } catch (err) {
    findings.push(`platform-catalog.json: not valid JSON (${err.message})`);
  }
  if (catalogJson) {
    const validation = catalogSeam.validateCatalog(catalogJson, new Date());
    if (!validation.ok) {
      for (const err of validation.errors) findings.push(`platform-catalog.json: ${err}`);
    }
  }

  const manifest = JSON.parse(read('manifest.json'));
  if (/full thinking (&|and) reasoning/i.test(manifest.description || '')) {
    findings.push('manifest.json: store description must not carry the removed universal-working slogan (ACE-03)');
  }

  return findings;
}

function main() {
  // --- Baseline record (branch/HEAD/manifest, founder-readable) ---
  const manifest = JSON.parse(read('manifest.json'));
  console.log('=== CinderACE Containment Baseline ===');
  console.log(`branch:         ${git(['rev-parse', '--abbrev-ref', 'HEAD'])}`);
  console.log(`HEAD:           ${git(['rev-parse', 'HEAD'])}`);
  console.log(`worktree:       ${git(['status', '--porcelain']).length === 0 ? 'clean' : 'uncommitted containment slice (expected for review)'}`);
  console.log(`manifest:       v${manifest.version} (MV${manifest.manifest_version})`);

  const findings = check();

  // --- ACE-03 catalog health (from the real validator) ---
  let catalogHealth = null;
  if (findings.length === 0) {
    try {
      const loaded = catalogSeam.parseAndValidate(read('platform-catalog.json'), new Date());
      catalogHealth = loaded.health;
    } catch (err) {
      catalogHealth = { healthy: false, reason: 'malformed' };
    }
  }

  if (findings.length === 0) {
    console.log('wiring:         OK — shared helpers cover themes/safety/runtime; packaging wired;');
    console.log('                ACE-03 catalog seam wired and bundled JSON validates.');
    console.log(`catalog:        ${catalogHealth.healthy ? 'healthy' : 'UNHEALTHY'} (${catalogHealth.reason}${catalogHealth.ageDays !== undefined ? `, ${catalogHealth.ageDays}d old` : ''}) — dated observations only, not live certification`);
  } else {
    console.error('FAIL — baseline inventory findings:');
    for (const finding of findings) {
      console.error(`  - ${finding}`);
    }
  }

  // --- Tracked runtime resource inventory ---
  const tracked = new Set(git(['ls-files']).split('\n'));
  const required = ['manifest.json', 'popup.html', 'popup.js', 'settings.html',
    'settings.js', 'html-safe.js', 'export-core.js', 'media-fetch.js', 'export-themes.js', 'pdf-lib.min.js',
    'pdf-lib.LICENSE.md', 'fontkit.min.js', 'fontkit.LICENSE.txt',
    'fonts/NotoSans-wdth-wght.ttf', 'fonts/NotoSans.OFL.txt',
    'fonts/NotoSansSymbols-wght.ttf', 'fonts/NotoSansSymbols.OFL.txt',
    'fonts/NotoSansSymbols2-Regular.ttf', 'fonts/NotoSansSymbols2.OFL.txt',
    'fonts/NotoSansMono-wdth-wght.ttf', 'fonts/NotoSansMono.OFL.txt',
    'fonts/NotoEmoji-wght.ttf', 'fonts/NotoEmoji.OFL.txt',
    'pdf-export.js', 'platform-catalog.js',
    'platform-catalog.json', 'background.js'];
  console.log('\n--- tracked runtime resources ---');
  for (const res of required) {
    const exists = fs.existsSync(path.join(REPO_ROOT, ...res.split('/')));
    console.log(`  ${exists ? (tracked.has(res) ? '[tracked]' : '[new]') : '[MISSING]'} ${res}`);
    if (!exists && res !== 'background.js') {
      findings.push(`${res} is required at runtime but missing from the worktree`);
    }
  }

  // --- Verification gaps (explicit, do not soften) ---
  console.log('\n--- verification gaps ---');
  console.log('  1. Store artifact equivalence: UNVERIFIED. The released Web Store');
  console.log('     package has not been recovered or hashed in this environment;');
  console.log('     "matches the released build" must not be claimed until it is.');
  console.log('  2. Browser-level rendering of generated views is not exercised here;');
  console.log('     tests cover emitted HTML semantics via Node vm, not pixels.');
  console.log('  3. The cumulative export diff includes a bounded background.js');
  console.log('     media-fetch bridge change and one bounded Kindroid adapter change:');
  console.log("     kindroid-scraper.js FETCH_AUDIO uses credentials: 'omit' for");
  console.log('     arbitrary URLs, with dedicated source/runtime coverage; no broader');
  console.log('     scraper repair is claimed. Payment/API credential code remains out');
  console.log('     of scope and is never printed by this inventory.');
  console.log('  4. ACE-03 catalog observations are dated user reports from ONE tested');
  console.log('     environment — LIVE-01..LIVE-14 certification is deferred to');
  console.log('     G2/PLAT-08/REL-02 and must not be implied by a healthy catalog.');

  process.exitCode = findings.length === 0 ? 0 : 1;
}

main();
