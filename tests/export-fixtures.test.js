// Development-only evidence checks for the deterministic export fixture harness.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const PDFLib = require('../pdf-lib.min.js');
const themes = require('../export-themes.js');
const { spawnSync } = require('node:child_process');
const harness = require('../scripts/generate-export-fixtures.js');

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return checksum.readUInt32BE(0);
}

function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const payload = Buffer.concat([name, data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(payload));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, payload, checksum]);
}

function makeRgbPng(firstPixel, secondPixel) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const scanline = Buffer.from([0, ...firstPixel, ...secondPixel]);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', require('node:zlib').deflateSync(scanline)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

test('fixture harness validates non-blank PNGs and rejects uniform stale output', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cinderace-fixture-png-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const validPath = path.join(directory, 'valid.png');
  const blankPath = path.join(directory, 'blank.png');
  fs.writeFileSync(validPath, makeRgbPng([255, 255, 255], [0, 0, 0]));
  fs.writeFileSync(blankPath, makeRgbPng([170, 170, 170], [170, 170, 170]));
  const valid = harness.validatePngFile(validPath);
  assert.equal(valid.ok, true);
  assert.equal(valid.sha256, crypto.createHash('sha256').update(fs.readFileSync(validPath)).digest('hex'));
  assert.equal(harness.validatePngFile(blankPath).ok, false);
});

test('fixture harness cleanup removes generated PNG evidence but preserves PDFs and unrelated files', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cinderace-fixture-clean-'));
  const rendered = path.join(directory, 'rendered');
  fs.mkdirSync(rendered);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'light.png'), 'stale');
  fs.writeFileSync(path.join(directory, 'dark.png'), 'stale');
  fs.writeFileSync(path.join(directory, 'claude-platform.png'), 'stale');
  fs.writeFileSync(path.join(directory, 'light.pdf'), '%PDF-');
  fs.writeFileSync(path.join(rendered, 'light-1.png'), 'stale');
  fs.writeFileSync(path.join(rendered, 'unrelated.png'), 'keep');
  harness.cleanupHarnessOutputs(directory, rendered);
  for (const file of ['light.png', 'dark.png', 'claude-platform.png', 'light-1.png']) {
    assert.equal(fs.existsSync(path.join(file === 'light-1.png' ? rendered : directory, file)), false, file);
  }
  assert.equal(fs.existsSync(path.join(directory, 'light.pdf')), true);
  assert.equal(fs.existsSync(path.join(rendered, 'unrelated.png')), true);
});

test('fixture harness discovers Poppler and records complete per-page PNG evidence', (t) => {
  const script = path.join(harness.OUT, '..', '..', '..', 'scripts', 'generate-export-fixtures.js');
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8', timeout: 180000, windowsHide: true, maxBuffer: 4 * 1024 * 1024
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(fs.readFileSync(path.join(harness.OUT, 'render-report.json'), 'utf8'));
  assert.equal(report.fixtures.length, 5);
  assert.ok(report.poppler && Array.isArray(report.poppler.candidates));
  assert.deepEqual(report.edge, {
    path: null,
    found: false,
    status: 'disabled-by-default',
    version: null,
    versionStatus: null,
    versionError: null
  });
  for (const fixture of report.fixtures) {
    assert.ok(fixture.pageCount > 0, fixture.file);
    assert.equal(fixture.render.pageCount, fixture.pageCount);
    assert.ok(Array.isArray(fixture.render.pngSha256));
    assert.equal(fixture.render.edge.attempted, false,
      'normal fixture generation must never launch Microsoft Edge');
    assert.match(fixture.render.edge.blocker, /disabled by default/i);
    if (!report.poppler.found) {
      t.skip(`Poppler unavailable: ${report.poppler.versionError}`);
      return;
    }
    assert.equal(fixture.render.poppler.ok, true, fixture.file);
    assert.equal(fixture.pngs.length, fixture.pageCount, fixture.file);
    assert.equal(fixture.render.pngSha256.length, fixture.pageCount, fixture.file);
    for (const png of fixture.pngs) {
      assert.equal(png.ok, true);
      assert.equal(fs.existsSync(png.path), true);
      assert.equal(harness.validatePngFile(png.path).sha256, png.sha256);
    }
  }
});

test('fixture harness keeps Edge rendering explicit opt-in', () => {
  const result = harness.tryRenderWithEdge(
    { found: true, path: 'C:/should-not-run/msedge.exe' },
    'C:/fixture.pdf',
    'C:/fixture.png'
  );
  assert.equal(result.attempted, false);
  assert.match(result.blocker, /CINDERACE_ENABLE_EDGE_RENDER=1/);
});

test('fixture Edge cleanup requires the exact owned profile marker', (t) => {
  fs.mkdirSync(harness.EDGE_RENDERED, { recursive: true });
  const profile = fs.mkdtempSync(path.join(harness.EDGE_RENDERED, 'profile-'));
  t.after(() => {
    if (fs.existsSync(profile)) fs.rmSync(profile, { recursive: true, force: true });
  });

  assert.equal(harness.isOwnedEdgeProfile(profile), false);
  assert.throws(() => harness.cleanupEdgeProcessTree(profile), /marker is missing or mismatched/);
  assert.throws(() => harness.cleanupEdgeStaging(), /unowned profile path/);
  assert.equal(fs.existsSync(profile), true, 'refused cleanup must preserve the profile');

  fs.writeFileSync(path.join(profile, harness.EDGE_PROFILE_MARKER), harness.EDGE_PROFILE_MARKER_CONTENT);
  assert.equal(harness.isOwnedEdgeProfile(profile), true);
  assert.doesNotThrow(() => harness.cleanupEdgeStaging());
  assert.equal(fs.existsSync(profile), false, 'only the verified owned profile may be removed');
});

test('fixture Edge launch arguments are isolated and cleanup cannot match unrelated profiles', (t) => {
  fs.mkdirSync(harness.EDGE_RENDERED, { recursive: true });
  const profile = fs.mkdtempSync(path.join(harness.EDGE_RENDERED, 'profile-'));
  t.after(() => {
    if (fs.existsSync(profile)) fs.rmSync(profile, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(profile, harness.EDGE_PROFILE_MARKER), harness.EDGE_PROFILE_MARKER_CONTENT);

  const args = harness.buildEdgeArguments(profile, 'C:/fixture/input.pdf', 'C:/fixture/output.png');
  assert.ok(args.includes(`--user-data-dir=${profile}`));
  assert.ok(args.includes('--screenshot=C:/fixture/output.png'));
  assert.equal(args.filter((arg) => arg.startsWith('--user-data-dir=')).length, 1);
  assert.equal(harness.edgeProcessCommandMatches(
    `msedge.exe --headless --user-data-dir="${profile}" --screenshot=C:/fixture/output.png`, profile), true);
  assert.equal(harness.edgeProcessCommandMatches(
    `msedge.exe --headless --user-data-dir=${profile}-unrelated`, profile), false);
  assert.equal(harness.edgeProcessCommandMatches(
    `chrome.exe --profile-directory="${profile}"`, profile), false);
  assert.equal(harness.edgeProcessCommandMatches(
    `msedge.exe --user-data-dir=C:/Users/fixture/User Data`, profile), false);
  assert.deepEqual(harness.edgeProcessCandidatePids([
    { ProcessId: 101, CommandLine: `msedge.exe --headless --user-data-dir="${profile}" --screenshot=x` },
    { ProcessId: 102, CommandLine: `msedge.exe --user-data-dir=${profile}-unrelated` },
    { ProcessId: 103, CommandLine: `msedge.exe --user-data-dir=${profile}suffix` },
    { ProcessId: 104, CommandLine: `chrome.exe --profile-directory="${profile}"` },
    { ProcessId: 105, CommandLine: `msedge.exe --user-data-dir=C:/Users/fixture/User Data` },
    { ProcessId: 106, CommandLine: `msedge.exe --headless --user-data-dir="${profile}" --user-data-dir="${profile}"` }
  ], profile), [101, 106], 'cleanup must target only exact owned profile arguments');
});

test('fixture inputs include semantic, link, malformed, media, and skipped-occurrence coverage', () => {
  const conversation = harness.fixtureConversation('claude');
  const media = harness.fixtureMedia();
  assert.match(conversation.messages[0].content, /Semantic fixture heading/);
  assert.match(conversation.messages[0].content, /javascript:alert/);
  assert.match(conversation.messages[0].content, /unclosed fenced suffix/);
  assert.ok(conversation.messages[1].content.includes('```javascript'));
  assert.equal(media.length, 8);
  assert.equal(media.find((entry) => entry.error)?.ordinal, 2);
  assert.ok(media.some((entry) => entry.messageIndex === 2), 'image-only fixture is present');
  assert.equal(media.find((entry) => entry.kind === 'metadata.image')?.ordinal, 4);
  assert.deepEqual(media.filter((entry) => entry.messageIndex === 1).map((entry) => [entry.ordinal, entry.name || entry.prompt || entry.alt]), [
    [5, 'Second paired normal card'], [6, 'Odd final normal card'], [7, 'Three-image final card']
  ]);
});

function fixturePageStreams(bytes) {
  const raw = Buffer.from(bytes).toString('latin1');
  const streams = [];
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)) {
    try { streams.push(zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1')); } catch {}
  }
  return streams;
}

function fixtureSearchableText(bytes) {
  return fixturePageStreams(bytes).flatMap((stream) => [...stream.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)]
    .map((match) => Buffer.from(match[1], 'hex').toString('latin1'))).join('\n');
}

function fixturePageTexts(bytes) {
  return fixturePageStreams(bytes).filter((stream) => stream.trimStart().startsWith('q\n'))
    .map((stream) => [...stream.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)]
      .map((match) => Buffer.from(match[1], 'hex').toString('latin1')).join('\n'));
}

function fixtureImageOperators(stream) {
  return [...stream.matchAll(/(?!(?:1 0 0 1 ))([\d.]+) 0 0 ([\d.]+) 0 0 cm\n1 0 0 1 0 0 cm\n\/Image-[^ ]+ Do/g)]
    .map((match) => [Number(match[1]), Number(match[2])]);
}

function fixturePageFill(hex) {
  return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255).join(' ') + ' rg';
}

test('fixture PDFs contain semantic searchable anchors, exact safe links, skipped ordinals, and image XObjects', async () => {
  for (const fixture of harness.FIXTURES) {
    const pdfPath = path.join(harness.OUT, fixture.file);
    const bytes = fs.readFileSync(pdfPath);
    const parsed = await PDFLib.PDFDocument.load(bytes);
    const text = fixtureSearchableText(bytes);
    const pageTexts = fixturePageTexts(bytes);
    assert.match(text, /Semantic fixture heading/);
    assert.match(text, /Deterministic landscape card/);
    assert.match(text, /Message image 1/);
    assert.match(text, /Message image 3/);
    assert.match(text, /unclosed fenced suffix/);
    assert.match(text, /unclosed code fence preserved as text/);
    assert.match(text, /Skipped: fixture-skipped/);
    const raw = Buffer.from(bytes).toString('latin1');
    assert.ok((raw.match(/\/Subtype\s*\/Image/g) || []).length >= 7, fixture.file);
    const pageStreams = fixturePageStreams(bytes).filter((stream) => stream.trimStart().startsWith('q\n'));
    assert.equal(pageStreams.length, parsed.getPageCount(), fixture.file);
    const expectedFill = fixturePageFill(themes.resolve(fixture.exportTheme, fixture.platform).page);
    assert.ok(pageStreams.every((stream) => stream.trimStart().startsWith('q\n' + expectedFill)), fixture.file);
    const annotations = parsed.getPages().flatMap((page) => page.node.Annots()?.asArray() || [])
      .map((ref) => parsed.context.lookup(ref));
    const uris = annotations.map((annotation) => annotation.lookup(PDFLib.PDFName.of('A'))
      ?.lookup(PDFLib.PDFName.of('URI'))?.asString()).filter(Boolean);
    assert.ok(uris.includes('https://fixture.test/safe?q=1'), fixture.file);
    assert.ok(!uris.some((uri) => /^javascript:/i.test(uri)), fixture.file);
    assert.equal(parsed.getPageCount(), 7, fixture.file);
    assert.equal((text.match(/CinderACE Archive/g) || []).length, 7, fixture.file);
    assert.equal(pageTexts.length, parsed.getPageCount(), `${fixture.file}: page-local stream count`);
    assert.match(pageTexts[0], /Semantic fixture heading/);
    assert.doesNotMatch(pageTexts[0], /Message image [1-8]/);
    assert.match(pageTexts[1], /Message image 1[\s\S]*Deterministic landscape card[\s\S]*Source:/);
    assert.match(pageTexts[1], /Message image 3[\s\S]*First paired normal card/);
    assert.doesNotMatch(pageTexts[1], /Message image 2/);
    assert.match(pageTexts[2], /Conversation image 4[\s\S]*Deterministic portrait card/);
    assert.match(pageTexts[5], /Message image 5[\s\S]*Message image 6/);
    assert.match(pageTexts[6], /Message image 7[\s\S]*Message image 8[\s\S]*Skipped:/);
    for (let index = 0; index < pageTexts.length; index++) {
      assert.match(pageTexts[index], new RegExp('Page ' + (index + 1) + ' of 7'));
    }
    const imageCounts = parsed.getPages().map((page) => {
      const xObject = page.node.Resources().lookup(PDFLib.PDFName.of('XObject'));
      return xObject ? xObject.entries().length : 0;
    });
    assert.deepEqual(imageCounts, [0, 2, 1, 0, 0, 2, 2], `${fixture.file}: page-local image ownership`);
    const expectedImageSizes = [[], [[320, 160], [200, 150]], [[160, 320]], [], [],
      [[150, 200], [120, 120]], [[140, 140], [180, 120]]];
    const actualImageSizes = pageTexts.map((pageText, index) => fixtureImageOperators(
      fixturePageStreams(bytes).filter((stream) => stream.trimStart().startsWith('q\n'))[index]));
    assert.deepEqual(actualImageSizes, expectedImageSizes, `${fixture.file}: no-upscale image plan`);
    const pageUris = parsed.getPages().map((page) => (page.node.Annots()?.asArray() || [])
      .map((ref) => parsed.context.lookup(ref).lookup(PDFLib.PDFName.of('A'))
        ?.lookup(PDFLib.PDFName.of('URI'))?.asString()).filter(Boolean));
    assert.deepEqual(pageUris, [
      ['https://fixture.test/safe?q=1', 'https://fixture.test/bare.'],
      ['https://fixture.test/landscape.png', 'https://fixture.test/normal-a.png'],
      ['https://fixture.test/portrait.png'], [], [],
      ['https://fixture.test/normal-b.png', 'https://fixture.test/normal-c.png'],
      ['https://fixture.test/normal-d.png', 'https://fixture.test/image-only.png']
    ], `${fixture.file}: page-local annotation ownership`);
    const footerDocument = await PDFLib.PDFDocument.create();
    const footerFont = await footerDocument.embedFont(PDFLib.StandardFonts.Helvetica);
    parsed.getPages().forEach((page) => {
      for (const ref of page.node.Annots()?.asArray() || []) {
        const rect = parsed.context.lookup(ref).lookup(PDFLib.PDFName.of('Rect')).asArray()
          .map((value) => value.asNumber());
        assert.equal(rect.length, 4);
        assert.ok(rect[0] >= 0 && rect[1] >= 0 && rect[2] > rect[0] && rect[3] > rect[1]);
        assert.ok(rect[2] <= page.getWidth() && rect[3] <= page.getHeight(),
          `${fixture.file}: annotation rectangle must stay on its page`);
      }
    });
    pageStreams.forEach((stream, index) => {
      const footerOperator = [...stream.matchAll(/1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm\s*<([0-9A-Fa-f]+)> Tj/g)]
        .map((match) => ({ x: Number(match[1]), y: Number(match[2]),
          text: Buffer.from(match[3], 'hex').toString('latin1') }))
        .find((entry) => /^Page \d+ of \d+$/.test(entry.text));
      assert.ok(footerOperator, `${fixture.file}: page ${index + 1} footer operator`);
      const footerWidth = footerFont.widthOfTextAtSize(footerOperator.text, 8);
      assert.ok(footerOperator.x + footerWidth <= parsed.getPages()[index].getWidth() - 28,
        `${fixture.file}: page ${index + 1} footer right bound`);
      assert.ok(footerOperator.y >= 0 && footerOperator.y + 8 <= 48,
        `${fixture.file}: page ${index + 1} footer vertical bound`);
    });
  }
});
