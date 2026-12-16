// Static + wiring checks: no remote font fetches in generated/saved views
// (SEC-03), shared helper load order, and packaging coverage.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { REPO_ROOT } = require('./helpers/load-classic.js');

const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

test('runtime sources contain no remote font imports', () => {
  for (const file of ['popup.js', 'pdf-export.js', 'export-themes.js', 'popup.html']) {
    const src = read(file);
    assert.ok(!src.includes('fonts.googleapis'), `${file}: no fonts.googleapis`);
    assert.ok(!src.includes('fonts.gstatic'), `${file}: no fonts.gstatic`);
    assert.ok(!src.includes('@import'), `${file}: no @import`);
  }
});

test('generated HTML exports contain no remote fetch triggers', () => {
  // Reuse the live formatters for a generated-output check (defense in depth
  // against a future regression reintroducing remote assets into templates).
  const { loadClassicBundle, evalInContext } = require('./helpers/load-classic.js');
  const bundle = loadClassicBundle(['export-themes.js', 'html-safe.js', 'popup.js']);
  evalInContext(bundle.context, `
    globalThis.__T = {
      formatAsHTML: formatAsHTML,
      formatDiaryAsHTML: formatDiaryAsHTML,
      formatMemoryAsHTML: formatMemoryAsHTML
    };
  `);
  const T = bundle.sandbox.__T;
  const outputs = [
    T.formatAsHTML([{ role: 'user', content: 'x' }], { title: 't', platform: 'claude', date: '' }, 't', '', 'claude', []),
    T.formatDiaryAsHTML([{ entryNumber: 1, content: 'x' }], { dayTitle: 'Monday' }),
    T.formatMemoryAsHTML([{ category: 'c', factCount: 1, facts: ['f'] }], {})
  ];
  for (const [i, out] of outputs.entries()) {
    assert.ok(!out.includes('@import'), `output ${i}: no @import`);
    assert.ok(!out.includes('fonts.googleapis'), `output ${i}: no Google Fonts`);
    assert.ok(!out.includes('<link'), `output ${i}: no <link> tags`);
    assert.ok(!out.includes('http://'), `output ${i}: no http:// references`);
    assert.ok(!out.includes('https://'), `output ${i}: no https:// references`);
  }
});

test('popup eagerly loads only startup helpers and defers PDF/font bundles', () => {
  for (const [page, main] of [['popup.html', 'popup.js']]) {
    const src = read(page);
    const helperAt = src.indexOf('<script src="html-safe.js"></script>');
    const mainAt = src.indexOf(`<script src="${main}"></script>`);
    assert.ok(helperAt !== -1, `${page}: html-safe.js script tag present`);
    assert.ok(mainAt !== -1, `${page}: ${main} script tag present`);
    assert.ok(helperAt < mainAt, `${page}: html-safe.js must load before ${main}`);
  }
  const popup = read('popup.html');
  const popupRuntime = read('popup.js');
  for (const resource of ['pdf-lib.min.js', 'fontkit.min.js', 'pdf-export.js']) {
    assert.ok(!popup.includes(`<script src="${resource}"></script>`),
      `${resource} must not block the initial popup parse`);
    assert.ok(popupRuntime.includes(`'${resource}'`),
      `${resource} must remain available through the local lazy loader`);
  }
  assert.ok(popup.indexOf('<script src="export-themes.js"></script>') < popup.indexOf('<script src="popup.js"></script>'));
  assert.ok(popup.indexOf('<script src="media-fetch.js"></script>') < popup.indexOf('<script src="popup.js"></script>'));
});

test('packaging inventory cannot omit html-safe.js', () => {
  // REL-01 adaptation (intent unchanged): html-safe.js must ship with the
  // other runtime scripts. The subject is now the tracked inventory
  // scripts/package-files.txt (the single ZIP source of truth); both
  // helper-required entries must be listed explicitly.
  const inv = read(path.join('scripts', 'package-files.txt'));
  assert.ok(inv.includes('html-safe.js'), 'packaging inventory must include html-safe.js');
  assert.match(inv, /^pdf-export\.js\s*$/m, 'packaging inventory must include pdf-export.js');
  assert.match(inv, /^export-themes\.js\s*$/m, 'packaging inventory must include export-themes.js');
  assert.match(inv, /^pdf-lib\.min\.js\s*$/m, 'packaging inventory must include pdf-lib.min.js');
  assert.match(inv, /^pdf-lib\.LICENSE\.md\s*$/m, 'packaging inventory must include the PDF library license');
  assert.match(inv, /^fontkit\.min\.js\s*$/m, 'packaging inventory must include the Unicode font engine');
  assert.match(inv, /^fonts\/NotoEmoji-wght\.ttf\s*$/m, 'packaging inventory must include the emoji font');
  assert.match(inv, /^fonts\/NotoSansSymbols2-Regular\.ttf\s*$/m,
    'packaging inventory must include the black circle fallback font');
  assert.match(inv, /^fonts\/NotoSansMono-wdth-wght\.ttf\s*$/m,
    'packaging inventory must include the math and box drawing fallback font');
  // The helper must sit in the shipped scripts group, not with the pages.
  const helperAt = inv.indexOf('html-safe.js');
  const pagesAt = inv.indexOf('popup.html');
  assert.ok(helperAt !== -1 && pagesAt !== -1 && helperAt > pagesAt,
    'html-safe.js must be listed with the runtime scripts in the inventory');
});
