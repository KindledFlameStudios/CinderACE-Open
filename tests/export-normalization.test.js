// ACE-02 tests: pure export helpers (result normalization, snapshot freeze,
// source drift, partial policy) plus packaging/wiring inventory.
// Requires the CURRENT runtime file directly — never a frozen copy.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../export-core.js');
const fs = require('node:fs');
const path = require('node:path');
const { REPO_ROOT } = require('./helpers/load-classic.js');

test('popup warning summary groups snapshot conflicts without hiding other capture failures', () => {
  const warnings = [
    'Conflicting ChatGPT turn identity/snapshot for turn:one#assistant:0 (content); later evidence.',
    'Conflicting ChatGPT turn identity/snapshot for turn:one#assistant:0 (content); earlier evidence.',
    'Conflicting ChatGPT turn identity/snapshot for turn:two#user:0 (content); later evidence.',
    'The newest ChatGPT boundary was not verified.',
    'Coverage metadata reports a partial capture.'
  ];
  const before = warnings.slice();
  const summary = core.summarizeCaptureWarnings(warnings);
  assert.match(summary, /2 ChatGPT message identities/);
  assert.match(summary, /Content fidelity needs review/);
  assert.match(summary, /newest ChatGPT boundary was not verified/);
  assert.doesNotMatch(summary, /turn:one|turn:two|Coverage metadata/);
  assert.deepEqual(warnings, before);
  assert.equal(core.summarizeCaptureWarnings(['Coverage metadata reports a partial capture.']),
    'Coverage metadata reports a partial capture.');
});

// ---------------------------------------------------------------------------
// normalizeExportResult — RUNTIME-01 envelope matrix
// ---------------------------------------------------------------------------

test('normalize: usable legacy shape {data:{metadata,messages}} with unknown fields preserved', () => {
  const response = {
    success: true,
    data: { metadata: { title: 't', platform: 'claude' }, messages: [{ role: 'user', content: 'hi' }], futureField: { a: 1 } },
    unknownTop: 'x'
  };
  const r = core.normalizeExportResult(response);
  assert.equal(r.ok, true);
  assert.equal(r.error, null);
  assert.equal(r.data, response.data, 'payload object identity preserved (unknown fields ride along)');
  assert.equal(r.partial, false);
  assert.deepEqual(r.warnings, []);
});

test('normalize: usable flat shape {metadata,messages}', () => {
  const r = core.normalizeExportResult({ metadata: { title: 't' }, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.ok, true);
  assert.equal(r.data.messages.length, 1);
});

test('normalize: top-level {error} propagates as error', () => {
  const r = core.normalizeExportResult({ success: false, error: 'extraction died' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'extraction died');
});

test('normalize: nested {data:{error}} propagates as error (never becomes success)', () => {
  const r = core.normalizeExportResult({ success: true, data: { error: 'selector broke', messages: [] } });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'selector broke');
});

test('normalize: null/missing messages and non-array messages are rejected', () => {
  for (const bad of [
    {},
    { metadata: {} },
    { messages: null },
    { messages: 'nope' },
    { messages: { 0: 'not-an-array' } },
    { data: null },
    { data: 'string-shape' }
  ]) {
    const r = core.normalizeExportResult(bad);
    assert.equal(r.ok, false, `case ${JSON.stringify(bad)} must be rejected`);
    assert.equal(typeof r.error, 'string');
    assert.ok(r.error.length > 0);
  }
});

test('normalize: messages:[] is "no usable conversation", never a success (ARCH-14)', () => {
  const r = core.normalizeExportResult({ success: true, data: { metadata: { title: 't' }, messages: [] } });
  assert.equal(r.ok, false);
  assert.match(r.error, /no usable conversation/i);
  // Even when warnings claim otherwise, empty stays rejected.
  const r2 = core.normalizeExportResult({ data: { messages: [], warnings: ['partial'] } });
  assert.equal(r2.ok, false);
});

test('normalize: all-unresolved turn records cannot become a successful export', () => {
  const unresolved = { role: 'assistant', content: '', captureStatus: 'unresolved' };
  const result = core.normalizeExportResult({
    metadata: { coverage: { partial: true, usable: 0 } },
    messages: [unresolved]
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /no usable message content/i);

  const mixed = core.normalizeExportResult({
    metadata: { coverage: { partial: true, usable: 1 } },
    messages: [{ role: 'user', content: 'captured' }, unresolved]
  });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.partial, true);
});

test('normalize: empty partial result keeps its diagnostic reason in the error', () => {
  const result = core.normalizeExportResult({
    metadata: {
      warnings: ['ChatGPT active conversation surface was ambiguous.'],
      coverage: {
        iterations: 17, elapsedMs: 30000, topReached: false, bottomReached: false,
        timeBoundExceeded: true, currentSurfaceChanged: false, scrollContainerReplaced: false
      }
    },
    messages: []
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /0 messages/);
  assert.match(result.error, /surface was ambiguous/);
  assert.match(result.error, /steps=17, elapsed=30s/);
  assert.match(result.error, /timeout=yes/);
});

test('normalize: null/undefined/non-object envelopes are rejected without crashing', () => {
  for (const bad of [null, undefined, 42, 'str', true]) {
    const r = core.normalizeExportResult(bad);
    assert.equal(r.ok, false);
    assert.equal(r.data, null);
  }
});

// Partial capture: warnings/coverage metadata must be preserved, not discarded.

test('normalize: non-empty partial result keeps messages and surfaces warnings', () => {
  const r = core.normalizeExportResult({
    data: {
      metadata: { title: 't' },
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }],
      warnings: ['virtualized viewport cut off 12 messages', 'images skipped']
    }
  });
  assert.equal(r.ok, true, 'partial but usable must stay usable');
  assert.equal(r.partial, true);
  assert.equal(r.warnings.length, 2);
  assert.equal(r.data.messages.length, 2, 'captured messages are NOT thrown away');
});

test('normalize: coverage metadata synthesizes a partial warning', () => {
  const covered = core.normalizeExportResult({
    data: { metadata: { coverage: { covered: 40, total: 55 } }, messages: [{ role: 'user', content: 'x' }] }
  });
  assert.equal(covered.ok, true);
  assert.equal(covered.partial, true);
  assert.match(covered.warnings[0], /40 of 55/);

  const flagged = core.normalizeExportResult({
    data: { metadata: { coverage: { partial: true } }, messages: [{ role: 'user', content: 'x' }] }
  });
  assert.equal(flagged.partial, true);
});

test('normalize: metadata-level warnings are picked up too', () => {
  const r = core.normalizeExportResult({
    data: { metadata: { warnings: ['lazy-load cutoff'] }, messages: [{ role: 'user', content: 'x' }] }
  });
  assert.equal(r.partial, true);
  assert.deepEqual(r.warnings, ['lazy-load cutoff']);
});

// ---------------------------------------------------------------------------
// freezeExportSnapshot / deepFreeze — RUNTIME-02
// ---------------------------------------------------------------------------

test('snapshot: complete shape is captured and deeply frozen', () => {
  const snapshot = core.freezeExportSnapshot({
    tab: { id: 7, windowId: 3, url: 'https://claude.ai/chat/abc', title: 'Convo' },
    settings: {
      platform: 'claude', format: 'markdown', destination: 'gdrive',
      names: { user: 'Alex', ai: 'Robin' },
      threadName: 'Thread', exportTheme: 'cinderace'
    },
    toggles: { includeImages: true, includeAudio: false, diaryMode: true },
    cloud: { notionPageId: 'p1', gdriveFolderId: 'f1', dropboxFolderPath: '/x' }
  });
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.tab));
  assert.ok(Object.isFrozen(snapshot.names));
  assert.ok(Object.isFrozen(snapshot.toggles));
  assert.ok(Object.isFrozen(snapshot.cloud));
  assert.equal(typeof snapshot.capturedAt, 'string');
  assert.deepEqual(snapshot.tab, { id: 7, windowId: 3, url: 'https://claude.ai/chat/abc', title: 'Convo' });
  assert.deepEqual(snapshot.names, { user: 'Alex', ai: 'Robin' });
  assert.deepEqual(snapshot.cloud.notionPageId, 'p1');
  assert.equal(snapshot.toggles.includeAudio, false, 'absent toggles normalize to false');
});

test('snapshot: mutation attempts cannot redirect an in-flight export', () => {
  const snapshot = core.freezeExportSnapshot({
    tab: { id: 1, url: 'https://x/c/1' },
    settings: { platform: 'claude', format: 'markdown', destination: 'download' }
  });
  assert.throws(() => { 'use strict'; snapshot.destination = 'notion'; }, TypeError);
  assert.throws(() => { 'use strict'; snapshot.tab.id = 99; }, TypeError);
  assert.throws(() => { 'use strict'; snapshot.names.user = 'Hacked'; }, TypeError);
  assert.equal(snapshot.destination, 'download');
  assert.equal(snapshot.tab.id, 1);
});

// ---------------------------------------------------------------------------
// hasSourceDrifted / normalizeSourceKey — RUNTIME-04
// ---------------------------------------------------------------------------

test('drift: same conversation binding is not drift', () => {
  const snapshot = core.freezeExportSnapshot({ tab: { id: 5, url: 'https://claude.ai/chat/abc' } });
  assert.equal(core.hasSourceDrifted(snapshot, { id: 5, url: 'https://claude.ai/chat/abc' }), false);
  // Hash-only change (anchor scroll) is not drift.
  assert.equal(core.hasSourceDrifted(snapshot, { id: 5, url: 'https://claude.ai/chat/abc#msg-42' }), false);
  // Trailing slash is not drift.
  assert.equal(core.hasSourceDrifted(snapshot, { id: 5, url: 'https://claude.ai/chat/abc/' }), false);
});

test('drift: navigation to a different conversation/tab/unverifiable state is drift', () => {
  const snapshot = core.freezeExportSnapshot({ tab: { id: 5, url: 'https://claude.ai/chat/abc' } });
  // Same tab, different conversation path (RUNTIME-04).
  assert.equal(core.hasSourceDrifted(snapshot, { id: 5, url: 'https://claude.ai/chat/OTHER' }), true);
  // Different tab id entirely.
  assert.equal(core.hasSourceDrifted(snapshot, { id: 99, url: 'https://claude.ai/chat/abc' }), true);
  // Missing live tab.
  assert.equal(core.hasSourceDrifted(snapshot, null), true);
  // Unverifiable URL (missing permission / empty) fails closed.
  assert.equal(core.hasSourceDrifted(snapshot, { id: 5, url: '' }), true);
  assert.equal(core.hasSourceDrifted(snapshot, { id: 5, url: 'not a url' }), true);
  // Degenerate snapshot fails closed.
  assert.equal(core.hasSourceDrifted(null, { id: 5, url: 'https://claude.ai/chat/abc' }), true);
});

test('drift: query-string identity participates (id in query is conversation identity)', () => {
  const snapshot = core.freezeExportSnapshot({ tab: { id: 5, url: 'https://x/c?convo=1' } });
  assert.equal(core.hasSourceDrifted(snapshot, { id: 5, url: 'https://x/c?convo=2' }), true);
  assert.equal(core.hasSourceDrifted(snapshot, { id: 5, url: 'https://x/c?convo=1' }), false);
});

// ---------------------------------------------------------------------------
// exportCanPreservePartial — the only safe partial path
// ---------------------------------------------------------------------------

test('partial policy: only pure-local download paths may preserve captured data', () => {
  const mk = (format, destination) => core.freezeExportSnapshot({
    tab: { id: 1, url: 'https://x/c' },
    settings: { format, destination }
  });
  assert.equal(core.exportCanPreservePartial(mk('markdown', 'download')), true);
  assert.equal(core.exportCanPreservePartial(mk('bulk', 'download')), true);
  assert.equal(core.exportCanPreservePartial(mk('pdf', 'download')), false, 'direct PDF generation must stop on source drift');
  assert.equal(core.exportCanPreservePartial(mk('markdown', 'notion')), false);
  assert.equal(core.exportCanPreservePartial(mk('markdown', 'gdrive')), false);
  assert.equal(core.exportCanPreservePartial(mk('markdown', 'dropbox')), false);
  assert.equal(core.exportCanPreservePartial(null), false);
});

// ---------------------------------------------------------------------------
// Wiring inventory: export-core.js must be loadable, wired and shipped
// ---------------------------------------------------------------------------

test('wiring: popup.html loads export-core.js before popup.js; package.sh ships it', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'popup.html'), 'utf8');
  const coreAt = html.indexOf('<script src="export-core.js"></script>');
  const popupAt = html.indexOf('<script src="popup.js"></script>');
  assert.ok(coreAt !== -1, 'popup.html must wire export-core.js');
  assert.ok(popupAt > coreAt, 'export-core.js must load before popup.js');

  // REL-01 adaptation (intent unchanged): export-core.js must ship — the
  // tracked inventory scripts/package-files.txt is what both packaging
  // scripts consume, and package.sh must consume that inventory.
  const pkg = fs.readFileSync(path.join(REPO_ROOT, 'package.sh'), 'utf8');
  assert.ok(pkg.includes('scripts/package-files.txt'),
    'package.sh must consume the tracked packaging inventory');
  const inventory = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'package-files.txt'), 'utf8');
  const invEntries = inventory.split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  assert.ok(invEntries.includes('export-core.js'), 'packaging inventory must include export-core.js');

  // No scripts/ (test helpers) may ever ship in the store package; the
  // verifier enforces the exact set against the built ZIP as well.
  assert.ok(invEntries.some((e) => e.includes('scripts/')) === false,
    'packaging inventory must never ship scripts/');
});
