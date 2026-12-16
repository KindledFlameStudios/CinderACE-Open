// Static inventory check: html-safe.js replaces every stale local escapeHtml
// regex copy in runtime sources. Fails if any runtime source still defines a
// local escapeHtml implementation instead of delegating to the shared helper.
// Never part of the store package — package.sh cannot ship scripts/.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { REPO_ROOT } = require('./helpers/load-classic.js');

const RUNTIME_SOURCES = ['popup.js', 'popup.html', 'pdf-export.js', 'export-themes.js'];
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

test('inventory: no runtime source re-implements escapeHtml locally', () => {
  for (const file of RUNTIME_SOURCES) {
    const src = read(file);
    const localAt = src.indexOf("const escapeHtml = (text) => text");
    const fnAt = src.indexOf("const escapeHtml = (text) => {");
    assert.ok(localAt === -1, `${file}: stale one-liner regex copy must be replaced`);
    assert.ok(fnAt === -1, `${file}: stale local escapeHtml body must be replaced`);
  }
});

test('inventory: runtime sources must not ship scripts/', () => {
  // REL-01 adaptation (intent unchanged): package.sh no longer holds a literal
  // zip list — the tracked inventory scripts/package-files.txt is the source
  // of truth both packaging scripts consume. The ban now targets the actual
  // ENTRIES that become the ZIP (comments/prose are ignored), and the verifier
  // additionally enforces an exact set match against the built artifact.
  const entries = read(path.join('scripts', 'package-files.txt'))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  assert.ok(entries.some((e) => e.includes('scripts/')) === false,
    'packaging inventory must never ship scripts/ (store publish ban)');
});

test('inventory: retired print-preview resources and claims are absent', () => {
  const all = ['popup.js', 'popup.html', 'export-core.js', 'pdf-export.js']
    .map(read).join('\n').toLowerCase();
  for (const stale of ['pdf-print', 'pdfjob_', 'pdfexportdata', 'window.print']) {
    assert.equal(all.includes(stale), false, `retired PDF preview marker remains: ${stale}`);
  }
});
