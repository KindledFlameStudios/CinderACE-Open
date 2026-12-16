// ACE-05 production generator tests.
// Uses the actual vendored pdf-lib UMD bundle and pdf-export.js runtime file.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const PDFLib = require('../pdf-lib.min.js');
global.PDFLib = PDFLib;
require('../media-fetch.js');
require('../export-themes.js');
const generator = require('../pdf-export.js');

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAH/AP/EABQQAQAAAAAAAAAAAAAAAAAAACD/2gAIAQEAAQUCkf/EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQMBAT8Bqf/EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQIBAT8Bqf/EABQQAQAAAAAAAAAAAAAAAAAAACD/2gAIAQEABj8Ckf/Z';

function decodePdfStream(objectBody) {
  const streamStart = objectBody.indexOf('stream');
  if (streamStart < 0) return null;
  const dictionary = objectBody.slice(0, streamStart);
  const lengthMatch = dictionary.match(/\/Length\s+(\d+)\b/);
  let dataStart = streamStart + 'stream'.length;
  if (objectBody[dataStart] === '\r') dataStart++;
  if (objectBody[dataStart] === '\n') dataStart++;
  const dataEnd = lengthMatch
    ? dataStart + Number(lengthMatch[1])
    : objectBody.indexOf('endstream', dataStart);
  if (dataEnd < dataStart) return null;
  const compressed = Buffer.from(objectBody.slice(dataStart, dataEnd), 'latin1');
  try {
    return zlib.inflateSync(compressed).toString('latin1');
  } catch {
    return null;
  }
}

function parsePdfObjects(bytes) {
  const raw = Buffer.from(bytes).toString('latin1');
  const objects = new Map();
  const objectRe = /(?:^|\r?\n)(\d+)\s+0\s+obj\b/g;
  let cursor = 0;
  let match;
  while (true) {
    objectRe.lastIndex = cursor;
    match = objectRe.exec(raw);
    if (!match) break;
    const objectId = Number(match[1]);
    const bodyStart = objectRe.lastIndex;
    const firstEndObj = raw.indexOf('endobj', bodyStart);
    if (firstEndObj < 0) break;
    const streamStart = raw.indexOf('stream', bodyStart);
    const hasStream = streamStart >= 0 && streamStart < firstEndObj;
    let objectEnd = firstEndObj;
    if (hasStream) {
      const dictionary = raw.slice(bodyStart, streamStart);
      const lengthMatch = dictionary.match(/\/Length\s+(\d+)\b/);
      let dataStart = streamStart + 'stream'.length;
      if (raw[dataStart] === '\r') dataStart++;
      if (raw[dataStart] === '\n') dataStart++;
      const dataEnd = lengthMatch
        ? dataStart + Number(lengthMatch[1])
        : raw.indexOf('endstream', dataStart);
      if (dataEnd < dataStart) break;
      objectEnd = raw.indexOf('endobj', dataEnd);
      if (objectEnd < 0) break;
    }
    objects.set(objectId, raw.slice(bodyStart, objectEnd));
    cursor = objectEnd + 'endobj'.length;
  }

  // pdf-lib stores page dictionaries in object streams. Expand those virtual
  // objects so page order can be tied to the page's own /Contents reference.
  for (const [objectId, body] of [...objects.entries()]) {
    if (!/\/Type\s*\/ObjStm\b/.test(body)) continue;
    const decoded = decodePdfStream(body);
    const firstMatch = body.match(/\/First\s+(\d+)/);
    const countMatch = body.match(/\/N\s+(\d+)/);
    if (!decoded || !firstMatch || !countMatch) continue;
    const first = Number(firstMatch[1]);
    const count = Number(countMatch[1]);
    const header = decoded.slice(0, first).trim().split(/\s+/).map(Number);
    const virtualBody = decoded.slice(first);
    for (let i = 0; i < count; i++) {
      const virtualId = header[i * 2];
      const offset = header[i * 2 + 1];
      const nextOffset = i + 1 < count ? header[i * 2 + 3] : virtualBody.length;
      if (Number.isFinite(virtualId) && Number.isFinite(offset) && Number.isFinite(nextOffset)) {
        objects.set(virtualId, virtualBody.slice(offset, nextOffset));
      }
    }
    objects.delete(objectId);
  }
  return objects;
}

function parseReferences(value) {
  return [...value.matchAll(/(\d+)\s+0\s+R/g)].map((entry) => Number(entry[1]));
}

function pageTreeOrder(objects) {
  const catalog = [...objects.values()].find((body) => /\/Type\s*\/Catalog\b/.test(body));
  if (!catalog) return [];
  const pagesMatch = catalog.match(/\/Pages\s+(\d+)\s+0\s+R\b/);
  if (!pagesMatch) return [];
  const pageRefs = [];
  const visited = new Set();

  function visit(reference) {
    if (visited.has(reference)) return;
    visited.add(reference);
    const body = objects.get(reference) || '';
    if (/\/Type\s*\/Pages\b/.test(body)) {
      const kidsMatch = body.match(/\/Kids\s*\[([\s\S]*?)\]/);
      if (kidsMatch) parseReferences(kidsMatch[1]).forEach(visit);
    } else if (/\/Type\s*\/Page\b/.test(body)) {
      pageRefs.push(reference);
    }
  }

  visit(Number(pagesMatch[1]));
  return pageRefs;
}

function pageContentReferences(pageBody) {
  const contentsOffset = pageBody.indexOf('/Contents');
  if (contentsOffset < 0) return [];
  const value = pageBody.slice(contentsOffset + '/Contents'.length);
  const arrayMatch = value.match(/^\s*\[([\s\S]*?)\]/);
  return parseReferences(arrayMatch ? arrayMatch[1] : value);
}

function extractPageStreams(bytes) {
  const objects = parsePdfObjects(bytes);
  return pageTreeOrder(objects).map((pageReference) => {
    const pageBody = objects.get(pageReference) || '';
    return pageContentReferences(pageBody)
      .map((reference) => decodePdfStream(objects.get(reference) || '') || '')
      .join('\n');
  });
}

function extractTextFromStream(stream) {
  const out = [];
  const textRe = /<([0-9A-Fa-f]+)>\s*Tj/g;
  let textMatch;
  while ((textMatch = textRe.exec(stream)) !== null) {
    out.push(Buffer.from(textMatch[1], 'hex').toString('latin1'));
  }
  return out.join('\n');
}

function inspectPdf(bytes) {
  const streams = extractPageStreams(bytes);
  return { streams, pageTexts: streams.map(extractTextFromStream) };
}

function extractHexText(bytes) {
  return inspectPdf(bytes).pageTexts.join('\n');
}

function extractTextOperators(bytes) {
  return extractPageStreams(bytes).map((stream, pageIndex) => {
    const operators = [];
    const textRe = /1 0 0 1 (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) Tm\s*<([0-9A-Fa-f]+)> Tj/g;
    let match;
    while ((match = textRe.exec(stream)) !== null) {
      operators.push({ pageIndex, x: Number(match[1]), y: Number(match[2]),
        text: Buffer.from(match[3], 'hex').toString('latin1') });
    }
    return operators;
  });
}

function extractPathRects(stream) {
  const lines = stream.split(/\r?\n/);
  const rects = [];
  for (let index = 0; index < lines.length; index++) {
    const transform = lines[index].match(/^1 0 0 1 (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) cm$/);
    if (!transform) continue;
    for (let cursor = index + 1; cursor < Math.min(lines.length, index + 16); cursor++) {
      if (lines[cursor] !== '0 0 m') continue;
      const heightLine = lines[cursor + 1]?.match(/^0 (-?\d+(?:\.\d+)?) l$/);
      const widthHeightLine = lines[cursor + 2]?.match(/^(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) l$/);
      const widthLine = lines[cursor + 3]?.match(/^(-?\d+(?:\.\d+)?) 0 l$/);
      if (heightLine && widthHeightLine && widthLine && lines[cursor + 4] === 'h' &&
          (lines[cursor + 5] === 'B' || lines[cursor + 5] === 'f')) {
        rects.push({ x: Number(transform[1]), y: Number(transform[2]),
          width: Number(widthLine[1]), height: Number(heightLine[1]) });
      }
      break;
    }
  }
  return rects;
}

function extractImageTransforms(stream) {
  const lines = stream.split(/\r?\n/);
  const images = [];
  for (let index = 0; index < lines.length; index++) {
    if (!/^\/Image-[^\s]+ Do$/.test(lines[index])) continue;
    let position = null;
    let size = null;
    for (let cursor = index - 1; cursor >= Math.max(0, index - 8); cursor--) {
      const positionMatch = lines[cursor].match(/^1 0 0 1 (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) cm$/);
      const sizeMatch = lines[cursor].match(/^(-?\d+(?:\.\d+)?) 0 0 (-?\d+(?:\.\d+)?) 0 0 cm$/);
      if (!position && positionMatch && (Number(positionMatch[1]) !== 0 || Number(positionMatch[2]) !== 0)) {
        position = { x: Number(positionMatch[1]), y: Number(positionMatch[2]) };
      }
      if (!size && sizeMatch) size = { width: Number(sizeMatch[1]), height: Number(sizeMatch[2]) };
    }
    if (position && size) {
      images.push(Object.assign({}, position, size, { pageIndex: 0 }));
    }
  }
  return images;
}

function makeSyntheticPdfForInspector() {
  const object = (id, body) => Buffer.from(id + ' 0 obj\n' + body + '\nendobj\n', 'latin1');
  const stream = (id, text) => {
    const compressed = zlib.deflateSync(Buffer.from(text, 'latin1'));
    return Buffer.concat([
      Buffer.from(id + ' 0 obj\n<< /Length ' + compressed.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'),
      compressed,
      Buffer.from('\nendstream\nendobj\n', 'latin1')
    ]);
  };
  return Buffer.concat([
    object(1, '<< /Type /Catalog /Pages 2 0 R >>'),
    object(2, '<< /Type /Pages /Kids [4 0 R 3 0 R] /Count 2 >>'),
    object(3, '<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>'),
    object(4, '<< /Type /Page /Parent 2 0 R /Contents [7 0 R 5 0 R] >>'),
    stream(5, 'BT <412D5345434F4E44> Tj ET'),
    stream(6, 'BT <422D4F4E45> Tj ET'),
    stream(7, 'BT <412D4649525354> Tj ET')
  ]);
}

test('page-aware inspector follows page-tree and content-stream serialization order', () => {
  const inspection = inspectPdf(makeSyntheticPdfForInspector());
  assert.deepEqual(inspection.pageTexts, ['A-FIRST\nA-SECOND', 'B-ONE']);
});

function makeConversation(messages, metadata) {
  return {
    metadata: metadata || { title: 'PDF Fixture', platform: 'claude', model: 'fixture', date: '2026-09-12' },
    names: { user: 'Fixture User', ai: 'Fixture Assistant' },
    messages
  };
}

function pngChunkOffset(bytes, wantedType) {
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = Buffer.from(bytes).readUInt32BE(offset);
    const type = Buffer.from(bytes.subarray(offset + 4, offset + 8)).toString('ascii');
    if (type === wantedType) return { offset, length };
    offset += 12 + length;
  }
  throw new Error('PNG fixture chunk not found: ' + wantedType);
}

function repairPngChunkCrc(bytes, wantedType) {
  const chunk = pngChunkOffset(bytes, wantedType);
  let crc = 0xffffffff;
  for (let i = chunk.offset + 4; i < chunk.offset + 8 + chunk.length; i++) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const crcOffset = chunk.offset + 8 + chunk.length;
  bytes[crcOffset] = (crc >>> 24) & 0xff;
  bytes[crcOffset + 1] = (crc >>> 16) & 0xff;
  bytes[crcOffset + 2] = (crc >>> 8) & 0xff;
  bytes[crcOffset + 3] = crc & 0xff;
}

function malformedPngFixtures() {
  const source = Uint8Array.from(Buffer.from(PNG_BASE64, 'base64'));
  const headerOnly = source.slice(0, 24);
  const truncated = source.slice(0, -1);
  const idat = pngChunkOffset(source, 'IDAT');
  const badLength = Uint8Array.from(source);
  badLength[idat.offset] = 0xff;
  badLength[idat.offset + 1] = 0xff;
  badLength[idat.offset + 2] = 0xff;
  badLength[idat.offset + 3] = 0xff;
  const badCrc = Uint8Array.from(source);
  badCrc[idat.offset + 8 + idat.length] ^= 0x01;
  const missingIend = source.slice(0, -12);
  return { headerOnly, truncated, badLength, badCrc, missingIend };
}

test('generator: actual output begins %PDF- and parses with pdf-lib', async () => {
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: 'PDF-SIGNATURE-ANCHOR' },
    { role: 'assistant', content: 'PDF-PARSER-ANCHOR' }
  ]), {});
  assert.equal(Buffer.from(bytes).subarray(0, 5).toString('ascii'), '%PDF-');
  const parsed = await PDFLib.PDFDocument.load(bytes);
  assert.equal(parsed.getPageCount(), 1);
  const inspection = inspectPdf(bytes);
  assert.equal(inspection.pageTexts.length, parsed.getPageCount());
  assert.match(inspection.pageTexts[0], /Page 1 of 1/);
  const text = inspection.pageTexts.join('\n');
  assert.match(text, /PDF-SIGNATURE-ANCHOR/);
  assert.match(text, /PDF-PARSER-ANCHOR/);
});

test('vendored pdf-lib is pinned, source-map closed, and license is present', () => {
  const bundle = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'pdf-lib.min.js'));
  assert.equal(crypto.createHash('sha256').update(bundle).digest('hex'),
    'edf01e3eaf21153b0643675006d0045cdbb9670a683afc18c1213a1a7269e04b');
  assert.doesNotMatch(bundle.toString('utf8'), /sourceMappingURL\s*=/,
    'the vendored browser bundle must not reference a missing source map');
  assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'pdf-lib.LICENSE.md'), 'utf8'), /MIT License/);
});

test('generator: long transcript paginates and preserves ordering/content', async () => {
  const messages = [];
  for (let i = 0; i < 180; i++) {
    messages.push({
      role: i % 2 ? 'assistant' : 'user',
      content: 'ORDER-ANCHOR-' + String(i).padStart(3, '0') + ' ' + 'wrapped content '.repeat(18)
    });
  }
  const bytes = await generator.generateConversationPdf(makeConversation(messages), {});
  const parsed = await PDFLib.PDFDocument.load(bytes);
  assert.ok(parsed.getPageCount() > 1, 'long transcript must paginate');
  const inspection = inspectPdf(bytes);
  assert.equal(inspection.pageTexts.length, parsed.getPageCount());
  for (let pageIndex = 0; pageIndex < inspection.pageTexts.length; pageIndex++) {
    assert.match(inspection.pageTexts[pageIndex], new RegExp('Page ' + (pageIndex + 1) + ' of ' + inspection.pageTexts.length));
  }
  const text = inspection.pageTexts.join('\n');
  let previous = -1;
  for (let i = 0; i < messages.length; i++) {
    const marker = 'ORDER-ANCHOR-' + String(i).padStart(3, '0');
    const at = text.indexOf(marker);
    assert.ok(at >= 0, 'missing extractable marker ' + marker);
    assert.ok(at > previous, 'message order changed around ' + marker);
    previous = at;
  }
});

test('generator: wrapping preserves whitespace, prefers word boundaries, and hard-wraps oversized tokens', () => {
  const font = { widthOfTextAtSize: (text) => text.length };
  const source = '  AA  BBB\n\n  tail';
  const lines = generator.wrapLine(font, source, 10, 5);
  assert.equal(lines.join(''), source.replace(/\n/g, ''));
  assert.ok(lines.every((line) => line.length <= 5));
  assert.equal(lines[2], '', 'blank source line must remain a blank output line');
  const prose = generator.wrapLine(font, 'alpha beta gamma', 10, 8);
  assert.deepEqual(prose, ['alpha ', 'beta ', 'gamma'], 'ordinary words should move intact when a line fills');
  const longToken = generator.wrapLine(font, 'extraordinary word', 10, 8);
  assert.equal(longToken.join(''), 'extraordinary word');
  assert.ok(longToken.some(line => line !== 'extraordinary' && !line.includes(' ')),
    'a token wider than the line remains safely hard-wrapped');
  assert.ok(generator.lineLeading(18) > generator.lineLeading(10),
    'title leading must scale with title size');
});

test('generator: title/platform/model/date, speakers, thinking/research, attachments and code survive', async () => {
  const bytes = await generator.generateConversationPdf(makeConversation([
    {
      role: 'user',
      content: 'CODE-START\n\n    const answer = 42;\n    return answer;\n\nCODE-END',
      attachments: [
        { name: 'fixture.txt', type: 'text/plain', extractedContent: 'ATTACHMENT-CONTENT-123' }
      ]
    },
    {
      role: 'assistant',
      thinking: 'THINKING-BLOCK-123',
      research: 'RESEARCH-BLOCK-456',
      content: 'CONTENT-AFTER-BLOCKS'
    }
  ], { title: 'TITLE-123', platform: 'claude', model: 'model-456', date: 'DATE-789' }), {});
  const text = extractHexText(bytes);
  for (const marker of [
    'TITLE-123', 'Platform: claude', 'Model: model-456', 'Date: DATE-789',
    'Fixture User', 'Fixture Assistant', 'THINKING-BLOCK-123',
    'RESEARCH-BLOCK-456', 'ATTACHMENT-CONTENT-123', 'CODE-START',
    'const answer = 42;', 'return answer;', 'CODE-END', 'CONTENT-AFTER-BLOCKS'
  ]) {
    assert.ok(text.includes(marker), 'missing marker: ' + marker);
  }
  assert.ok(text.indexOf('const answer = 42;') < text.indexOf('return answer;'));
});

test('generator: fenced code is archival, hides presentation markup, and paginates', async () => {
  const longCode = Array.from({ length: 90 }, (_, index) =>
    'CODE-CROSS-PAGE-' + String(index).padStart(3, '0') + '    const value = ' + index + ';'
  );
  const content = [
    'INLINE-KEEP ```inline```',
    '```javascript',
    'CODE-VALID-000',
    '',
    '  CODE-VALID-001',
    '\tCODE-TAB',
    ...longCode,
    '```',
    'INVALID-KEEP ```broken```',
    '    ```invalid-leading',
    '```unclosed',
    'UNCLOSED-KEEP'
  ].join('\n');
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content }
  ]), {});
  const inspection = inspectPdf(bytes);
  const text = inspection.pageTexts.join('\n');
  assert.ok(inspection.pageTexts.length > 1, 'a long code block must paginate');
  assert.match(text, /INLINE-KEEP ```inline```/);
  assert.match(text, /INVALID-KEEP ```broken```/);
  assert.match(text, /    ```invalid-leading/);
  assert.match(text, /```unclosed/);
  assert.match(text, /UNCLOSED-KEEP/);
  assert.doesNotMatch(text, /```javascript/);
  assert.match(text, /CODE-VALID-000/);
  assert.match(text, /  CODE-VALID-001/);
  assert.match(text, /    CODE-TAB/);
  assert.match(text, /CODE-CROSS-PAGE-089/);
  assert.ok(inspection.streams.some((stream) => /\/Courier-[^\s]+\s+9\.5\s+Tf/.test(stream)),
    'closed code must use a 9.5pt Courier font resource');
  assert.ok(inspection.streams.some((stream) =>
    /0\.09019607843137255 0\.09803921568627451 0\.11372549019607843 rg/.test(stream) && /\nf\n/.test(stream)),
  'closed code must draw the themed code-panel rectangle');
  assert.ok(text.indexOf('CODE-VALID-000') < text.indexOf('CODE-CROSS-PAGE-089'));
});

test('generator: fence grammar explicitly handles bare, unclosed, inline, and invalid fences', () => {
  assert.deepEqual(generator.parseContentBlocks('BEFORE\n```\nBARE-CODE\n```\nAFTER'), [
    { type: 'text', text: 'BEFORE' },
    { type: 'code', lines: ['BARE-CODE'] },
    { type: 'text', text: 'AFTER' }
  ]);
  assert.deepEqual(generator.parseContentBlocks('```\nUNCLOSED-BARE'), [
    { type: 'text', text: '```\nUNCLOSED-BARE' }
  ]);
  assert.deepEqual(generator.parseContentBlocks([
    'INLINE ```literal```',
    '    ```four-leading-spaces',
    '```language`backtick',
    '```',
    'literal-after-invalid'
  ].join('\n')), [{
    type: 'text',
    text: [
      'INLINE ```literal```',
      '    ```four-leading-spaces',
      '```language`backtick',
      '```',
      'literal-after-invalid'
    ].join('\n')
  }]);
});

test('legacy parseContentBlocks keeps the frozen public shapes for ordinary, valid, invalid, and unclosed input', () => {
  assert.deepEqual(generator.parseContentBlocks('ordinary'), [{ type: 'text', text: 'ordinary' }]);
  assert.deepEqual(generator.parseContentBlocks('```javascript\ncode\n```'), [
    { type: 'code', lines: ['code'] }
  ]);
  assert.deepEqual(generator.parseContentBlocks('    ```invalid-leading\n```'), [
    { type: 'text', text: '    ```invalid-leading\n```' }
  ]);
  assert.deepEqual(generator.parseContentBlocks('```javascript\nunclosed'), [
    { type: 'text', text: '```javascript\nunclosed' }
  ]);
});

test('generator: detailed semantic parser is immutable and honors block boundaries', () => {
  const detailed = generator.parseDetailedContent([
    '# Heading',
    '- first',
    'unmarked continuation is ordinary',
    '> quote',
    '>',
    '> after blank',
    '---',
    '`inline` [label](https://example.test/path) https://bare.test/x',
    '```',
    '# locked heading',
    '[locked](https://locked.test)',
  ].join('\n'), 7);
  assert.equal(Object.isFrozen(detailed), true);
  assert.equal(Object.isFrozen(detailed.blocks), true);
  assert.deepEqual(detailed.blocks.map((block) => block.type),
    ['heading', 'list', 'paragraph', 'quote', 'rule', 'paragraph', 'paragraph']);
  assert.equal(detailed.blocks[0].level, 1);
  assert.equal(detailed.blocks[1].items.length, 1);
  assert.match(detailed.blocks[2].text, /unmarked continuation/);
  assert.equal(detailed.blocks[3].lines.length, 3, 'blank quote marker is preserved');
  assert.deepEqual(detailed.blocks[5].runs.map((run) => run.type), ['code', 'text', 'link', 'text', 'link']);
  assert.equal(detailed.blocks[5].runs[2].uri, 'https://example.test/path');
  assert.equal(detailed.blocks[6].literalSuffix, true);
  assert.deepEqual(detailed.blocks[6].runs, [{ type: 'text', text: '```\n# locked heading\n[locked](https://locked.test)' }]);
  assert.deepEqual(detailed.diagnostics, ['Message 7: unclosed code fence preserved as text']);
});

test('generator: Markdown pipe tables require a delimiter and preserve cell runs/alignment', () => {
  const table = generator.parseDetailedContent([
    '###### Detail heading',
    '',
    '| Feature | Description | Reference | Status |',
    '| :--- | :---: | ---: | --- |',
    '| Unicode 🔥 | first line<br>second line | [Details](https://fixture.test/detail) | Ready |',
    '| escaped \\| pipe | inline `x|y` | Plain text | Done |',
    '',
    'Closing paragraph'
  ].join('\n'));
  assert.deepEqual(table.blocks.map(block => block.type), ['heading', 'table', 'paragraph']);
  assert.equal(table.blocks[0].level, 6, 'source heading levels through h6 stay distinguishable');
  const block = table.blocks[1];
  assert.deepEqual(block.alignments, ['left', 'center', 'right', 'left']);
  assert.equal(block.rows.length, 3);
  assert.equal(block.rows[1].cells[0].text, 'Unicode 🔥');
  assert.equal(block.rows[1].cells[1].text, 'first line\nsecond line');
  assert.equal(block.rows[1].cells[2].runs[0].type, 'link');
  assert.equal(block.rows[1].cells[2].runs[0].uri, 'https://fixture.test/detail');
  assert.equal(block.rows[2].cells[0].text, 'escaped | pipe');
  assert.ok(block.rows[2].cells[1].runs.some(run => run.type === 'code'), 'inline code remains a monospace run');
  const prose = generator.parseDetailedContent('This prose has | a literal bar.\nIt is not a table row.');
  assert.ok(prose.blocks.every(candidate => candidate.type !== 'table'), 'pipe prose without a delimiter stays literal');
  assert.ok(Object.isFrozen(block.rows[1].cells[2].runs), 'table inline runs are immutable with the semantic plan');
  const codeBreak = generator.parseDetailedContent([
    '| Literal | Real break |', '| --- | --- |', '| `literal <br> tag` | first<br>second |'
  ].join('\n')).blocks[0].rows[1].cells;
  assert.equal(codeBreak[0].text, 'literal <br> tag', 'HTML-looking text inside inline code remains literal');
  assert.ok(codeBreak[0].runs.some(run => run.type === 'code' && run.text === 'literal <br> tag'));
  assert.equal(codeBreak[1].text, 'first\nsecond', 'a real table break still creates a line boundary');
  const encodedBackslash = generator.parseDetailedContent([
    '| Reference | Status |', '| --- | --- |', '| [Unsafe](https://fixture.test/a&#92;b) | Ready |'
  ].join('\n')).blocks.find(block => block.type === 'table').rows[1].cells[0];
  assert.equal(encodedBackslash.text, '[Unsafe](https://fixture.test/a\\b)');
  assert.deepEqual(encodedBackslash.runs.map(run => run.type), ['text'],
    'entity decoding must revalidate link URIs and leave an invalid destination as literal text');
});

test('generator: decoded table link backslashes stay literal and create no annotation', async () => {
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'assistant', content: '| Reference | Status |\n| --- | --- |\n| [Unsafe](https://fixture.test/a&#92;b) | Ready |' }
  ]), {});
  const parsed = await PDFLib.PDFDocument.load(bytes);
  const annotations = parsed.getPages().flatMap(page => page.node.Annots()?.asArray() || []);
  assert.equal(annotations.length, 0, 'a URI that becomes unsafe after entity decoding cannot gain an annotation');
  assert.match(extractHexText(bytes), /\[Unsafe\]\(https:\/\/fixture\.test\/a\\b\)/,
    'the rejected link label and decoded destination remain visible as literal text');
});

test('generator: four-column tables repeat headers and preserve oversized rows, links, and Unicode', async () => {
  const segments = Array.from({ length: 42 }, (_, index) =>
    'SPLIT-ROW-' + String(index).padStart(3, '0') + ' alpha beta gamma delta epsilon zeta eta theta iota kappa');
  const source = [
    '| Region | Measure | Notes | Reference |',
    '| :--- | :---: | ---: | --- |',
    '| North | 47 | first line<br>second line | [Details](https://fixture.test/table) |',
    '| South | 83 | ' + segments.join('<br>') + ' | Unicode 🔥 |'
  ].join('\n');
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'assistant', content: source }
  ]), { exportTheme: 'dark', platform: 'perplexity' });
  const parsed = await PDFLib.PDFDocument.load(bytes);
  const inspection = inspectPdf(bytes);
  assert.ok(parsed.getPageCount() > 1, 'the oversized cell must continue on later pages');
  assert.equal(inspection.pageTexts.length, parsed.getPageCount());
  for (const [pageIndex, pageText] of inspection.pageTexts.entries()) {
    assert.match(pageText, /Region/,
      'table header must repeat on continuation page ' + (pageIndex + 1));
    for (const heading of ['Measure', 'Notes', 'Reference']) {
      assert.match(pageText, new RegExp(heading),
        'all four header cells must repeat on continuation page ' + (pageIndex + 1));
    }
  }
  const text = inspection.pageTexts.join('\n');
  assert.ok(text.indexOf('North') < text.indexOf('47'));
  assert.ok(text.indexOf('47') < text.indexOf('first line'));
  assert.ok(text.indexOf('first line') < text.indexOf('second line'));
  assert.ok(text.indexOf('second line') < text.indexOf('Details'));
  assert.ok(text.indexOf('Details') < text.indexOf('South'));
  let previous = -1;
  for (let index = 0; index < segments.length; index++) {
    const marker = 'SPLIT-ROW-' + String(index).padStart(3, '0');
    const at = text.indexOf(marker);
    assert.ok(at >= 0, 'oversized table cell lost ' + marker);
    assert.ok(at > previous, 'oversized table cell changed marker order at ' + marker);
    previous = at;
  }
  const annotations = parsed.getPages().flatMap(page => page.node.Annots()?.asArray() || []);
  const links = annotations.map(ref => parsed.context.lookup(ref)
    .lookup(PDFLib.PDFName.of('A')).lookup(PDFLib.PDFName.of('URI')).asString());
  assert.ok(links.includes('https://fixture.test/table'), 'table links retain their URI annotation');
  assert.match(text, /Unicode/);
});

test('generator: strict URI and inline precedence keep unsafe/code URLs literal', () => {
  for (const unsafe of ['javascript:alert(1)', 'https://', 'https://user:pass@example.test',
    'https://example.test/a b', 'https://example.test/é', 'https://example.test/' + 'x'.repeat(2048)]) {
    assert.equal(generator.isStrictUri(unsafe), false, unsafe);
  }
  const runs = generator.parseInlineRuns('`https://code.test` [bad](javascript:alert(1)) https://safe.test/a');
  assert.deepEqual(runs.map((run) => run.type), ['code', 'text', 'link']);
  assert.equal(runs[0].text, 'https://code.test');
  assert.match(runs[1].text, /\[bad\]\(javascript:alert\(1\)\)/);
  assert.equal(runs[2].uri, 'https://safe.test/a');
});

test('generator: Replika diary structure becomes searchable WinAnsi headings without separator glyphs', async () => {
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'system', isDayHeader: true, content: '── Monday, September 15 ──' },
    { role: 'user', content: 'Diary entry one' },
    { role: 'user', content: 'Diary entry two' }
  ], { title: 'Diary', platform: 'replika', contentType: 'diary' }), {
    exportTheme: 'dark', platform: 'replika'
  });
  const text = extractHexText(bytes);
  assert.match(text, /Monday, September 15/);
  assert.ok(text.indexOf('Diary entry one') < text.indexOf('Diary entry two'));
  assert.doesNotMatch(text, /\u2500/);
});

test('generator: Replika memory categories become searchable headings and preserve fact order', async () => {
  const bytes = await generator.generateConversationPdf(makeConversation([
    { category: 'Facts', facts: ['First fact', 'Second fact'], content: 'First fact\nSecond fact' },
    { category: 'Preferences', facts: ['Tea'] }
  ], { title: 'Memory', platform: 'replika', contentType: 'memory' }), {
    exportTheme: 'cinderace', platform: 'replika'
  });
  const text = extractHexText(bytes);
  assert.ok(text.indexOf('Facts') < text.indexOf('First fact'));
  assert.ok(text.indexOf('First fact') < text.indexOf('Second fact'));
  assert.ok(text.indexOf('Second fact') < text.indexOf('Preferences'));
  assert.match(text, /Tea/);
  assert.equal((text.match(/First fact/g) || []).length, 1,
    'scraper compatibility content must not duplicate structured facts');
  assert.equal((text.match(/Second fact/g) || []).length, 1,
    'scraper compatibility content must not duplicate structured facts');
  assert.doesNotMatch(text, /\u2500/);
});

test('generator: semantic links create exact URI annotations and omit code/unsafe links', async () => {
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: '`https://code.test` [safe](https://safe.test/a?x=1) https://bare.test/b javascript:alert(1)' }
  ]), {});
  const parsed = await PDFLib.PDFDocument.load(bytes);
  const annots = parsed.getPages().flatMap((page) => page.node.Annots()?.asArray() || []);
  assert.equal(annots.length, 2);
  const uris = annots.map((ref) => parsed.context.lookup(ref)
    .lookup(PDFLib.PDFName.of('A')).lookup(PDFLib.PDFName.of('URI')).asString());
  assert.deepEqual(uris, ['https://safe.test/a?x=1', 'https://bare.test/b']);
  assert.match(extractHexText(bytes), /javascript:alert/);
});

test('generator: annotation writer fails closed for foreign pages/writers and preserves existing Annots', async () => {
  const first = await PDFLib.PDFDocument.create();
  const second = await PDFLib.PDFDocument.create();
  const firstPage = first.addPage();
  const secondPage = second.addPage();
  assert.equal(generator.appendLinkAnnotation(first, secondPage,
    { x: 10, y: 10, width: 20, height: 10 }, 'https://fixture.test/foreign'), false);
  const existing = first.context.obj({ Type: PDFLib.PDFName.of('Annot'), Subtype: PDFLib.PDFName.of('Text') });
  firstPage.node.addAnnot(first.context.register(existing));
  assert.equal(firstPage.node.Annots().size(), 1);
  assert.equal(generator.appendLinkAnnotation(first, firstPage,
    { x: 10, y: 10, width: 20, height: 10 }, 'https://fixture.test/ok'), true);
  assert.equal(firstPage.node.Annots().size(), 2);
  const originalAdd = firstPage.node.addAnnot;
  firstPage.node.addAnnot = () => { throw new Error('simulated annotation writer failure'); };
  try {
    assert.equal(generator.appendLinkAnnotation(first, firstPage,
      { x: 10, y: 10, width: 20, height: 10 }, 'https://fixture.test/fail'), false);
  } finally {
    firstPage.node.addAnnot = originalAdd;
  }
  firstPage.node.addAnnot = () => {};
  try {
    assert.equal(generator.appendLinkAnnotation(first, firstPage,
      { x: 10, y: 10, width: 20, height: 10 }, 'https://fixture.test/no-op'), false,
    'a silent annotation writer must fail closed');
  } finally {
    firstPage.node.addAnnot = originalAdd;
  }
  const originalRegister = first.context.register;
  first.context.register = () => { throw new Error('simulated registration failure'); };
  try {
    assert.equal(generator.appendLinkAnnotation(first, firstPage,
      { x: 10, y: 10, width: 20, height: 10 }, 'https://fixture.test/register-fail'), false);
  } finally {
    first.context.register = originalRegister;
  }
});

test('generator: media card plan keeps label/source text and bitmap inside non-overlapping bounds', async () => {
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: 'CARD-GEOMETRY-ANCHOR' }
  ]), {
    includeImages: true,
    fetchedImages: [{
      messageIndex: 0, attachmentIndex: 0, kind: 'msg.images', ordinal: 1,
      occurrenceId: 'card-geometry', url: 'https://fixture.test/card.png',
      caption: 'Card caption stays above bitmap', type: 'image/png',
      base64: 'data:image/png;base64,' + PNG_BASE64
    }]
  });
  const streams = extractPageStreams(bytes);
  const operators = extractTextOperators(bytes).flat();
  const label = operators.find((entry) => entry.text === 'Message image 1');
  const caption = operators.find((entry) => entry.text === 'Card caption stays above bitmap');
  const sourcePrefix = operators.find((entry) => entry.text === 'Source: ');
  const sourceUrl = operators.find((entry) => entry.text === 'https://fixture.test/card.png');
  assert.ok(label && caption && sourcePrefix && sourceUrl, 'card label/caption/source must remain complete');

  const card = extractPathRects(streams[0]).find((rect) => rect.x === 60 && rect.width === 484 && rect.height < 200);
  assert.ok(card, 'card border must be serialized as a planned rectangle');
  const fontDocument = await PDFLib.PDFDocument.create();
  const helv = await fontDocument.embedFont(PDFLib.StandardFonts.Helvetica);
  const helvBold = await fontDocument.embedFont(PDFLib.StandardFonts.HelveticaBold);
  for (const [entry, font, size] of [[label, helvBold, 9], [caption, helv, 9],
    [sourcePrefix, helv, 8.5], [sourceUrl, helv, 8.5]]) {
    assert.ok(entry.x >= card.x + 10 && entry.x + font.widthOfTextAtSize(entry.text, size) <= card.x + card.width - 10,
      `${entry.text} must stay inside card horizontal padding`);
    assert.ok(entry.y >= card.y && entry.y + size + 1 <= card.y + card.height,
      `${entry.text} must stay inside card vertical bounds`);
  }
  assert.equal(sourcePrefix.y, sourceUrl.y, 'source prefix and URL must share the planned source baseline');
  const image = extractImageTransforms(streams[0])[0];
  assert.ok(image, 'bitmap transform must be serialized');
  assert.ok(image.x >= card.x + 10 && image.x + image.width <= card.x + card.width - 10,
    'bitmap must stay inside card horizontal padding');
  assert.ok(image.y >= card.y && image.y + image.height <= card.y + card.height - 2,
    'bitmap must stay inside card bounds');
  assert.ok(image.y + image.height <= Math.min(label.y, caption.y, sourcePrefix.y),
    'bitmap must be below every planned card text baseline');

  const parsed = await PDFLib.PDFDocument.load(bytes);
  const annotationRefs = parsed.getPages()[0].node.Annots()?.asArray() || [];
  const sourceAnnotation = annotationRefs.map((ref) => parsed.context.lookup(ref))
    .find((annotation) => annotation.lookup(PDFLib.PDFName.of('A'))
      ?.lookup(PDFLib.PDFName.of('URI'))?.asString() === 'https://fixture.test/card.png');
  assert.ok(sourceAnnotation, 'source row must retain its exact URI annotation');
  const annotationRect = sourceAnnotation.lookup(PDFLib.PDFName.of('Rect')).asArray().map((value) => value.asNumber());
  assert.ok(annotationRect[0] >= card.x && annotationRect[1] >= card.y &&
    annotationRect[2] <= card.x + card.width && annotationRect[3] <= card.y + card.height,
  'source annotation rectangle must stay inside the card');
});

test('generator: thinking/research/attachment panels keep planned text inside drawn rectangles', async () => {
  const bytes = await generator.generateConversationPdf(makeConversation([{
    role: 'assistant',
    thinking: 'THINKING-GEOMETRY-ANCHOR',
    research: 'RESEARCH-GEOMETRY-ANCHOR',
    attachments: [{ name: 'notes.txt', extractedContent: 'ATTACHMENT-GEOMETRY-ANCHOR' }],
    content: 'GENERIC-PANEL-ANCHOR'
  }]), {});
  const streams = extractPageStreams(bytes);
  const operators = extractTextOperators(bytes).flat();
  const panels = extractPathRects(streams[0]).filter((rect) => rect.x === 60 && rect.width === 476);
  assert.equal(panels.length, 3, 'thinking, research and attachment panels must each draw one rectangle');
  panels.forEach((panel) => {
    assert.ok(panel.y >= 64, 'generic panel must remain above the footer zone');
    assert.ok(panel.y + panel.height <= 736, 'generic panel must remain within the page content top');
    const panelOperators = operators.filter((entry) =>
      entry.x >= panel.x && entry.x <= panel.x + panel.width &&
      entry.y >= panel.y && entry.y + 12 <= panel.y + panel.height);
    assert.ok(panelOperators.length >= 2, 'drawn panel must contain its heading and body operators');
    panelOperators.forEach((entry) => {
      assert.ok(entry.x >= panel.x && entry.x <= panel.x + 12,
        'generic panel text must use the measured left inset');
      assert.ok(entry.y >= panel.y && entry.y + 12 <= panel.y + panel.height,
        'generic panel baseline must stay within its own measured rectangle');
    });
  });
  for (const marker of ['Thinking', 'THINKING-GEOMETRY-ANCHOR', 'Research',
    'RESEARCH-GEOMETRY-ANCHOR', 'Attachment: notes.txt', 'ATTACHMENT-GEOMETRY-ANCHOR']) {
    const entry = operators.find((candidate) => candidate.text === marker);
    assert.ok(entry, 'missing generic panel marker ' + marker);
    assert.ok(panels.some((panel) => entry.x >= panel.x && entry.x <= panel.x + panel.width &&
      entry.y >= panel.y && entry.y + 12 <= panel.y + panel.height),
    'measured/drawn panel coordinates must contain ' + marker);
  }
});

test('generator: long code plan preserves unique CODE_LEAD baselines and panel containment', async () => {
  const codeLines = Array.from({ length: 105 }, (_, index) =>
    `const value_${String(index).padStart(3, '0')} = ${index};`);
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'assistant', content: '```javascript\n' + codeLines.join('\n') + '\n```' }
  ]), {});
  const streams = extractPageStreams(bytes);
  const operators = extractTextOperators(bytes);
  const codeByPage = operators.map((entries) => entries.filter((entry) => /^const value_\d{3} = \d+;$/.test(entry.text)));
  const codeEntries = codeByPage.flat();
  assert.equal(codeEntries.length, 105, 'every code line must be serialized exactly once');
  assert.deepEqual(codeEntries.map((entry) => entry.text), codeLines,
    'code lines must preserve complete source order across pages');
  assert.ok(codeByPage.length > 1, '105-line code fixture must paginate');
  const fontDocument = await PDFLib.PDFDocument.create();
  const courier = await fontDocument.embedFont(PDFLib.StandardFonts.Courier);
  codeByPage.forEach((pageEntries, pageIndex) => {
    for (let index = 1; index < pageEntries.length; index++) {
      assert.equal(pageEntries[index - 1].y - pageEntries[index].y, 13,
        `page ${pageIndex + 1}: code baselines must descend exactly CODE_LEAD`);
      assert.notEqual(pageEntries[index - 1].y, pageEntries[index].y,
        `page ${pageIndex + 1}: code baselines must be unique`);
    }
    assert.ok(pageEntries.every((entry) => entry.y >= 48),
      `page ${pageIndex + 1}: code must remain above the footer zone`);
    const panel = extractPathRects(streams[pageIndex]).find((rect) => rect.x === 56 && rect.width === 484 && rect.height > 100);
    assert.ok(panel, `page ${pageIndex + 1}: code panel must be serialized`);
    pageEntries.forEach((entry) => {
      assert.ok(entry.x >= panel.x && entry.x + courier.widthOfTextAtSize(entry.text, 9.5) <= panel.x + panel.width,
        `page ${pageIndex + 1}: code line must remain inside panel horizontally`);
      assert.ok(entry.y >= panel.y && entry.y + 9.5 + 1 <= panel.y + panel.height,
        `page ${pageIndex + 1}: code line must remain inside panel vertically`);
    });
  });
});

test('generator: footer text operators stay within the planned footer bounds', async () => {
  const codeLines = Array.from({ length: 105 }, (_, index) => `const footer_${index} = ${index};`);
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'assistant', content: '```\n' + codeLines.join('\n') + '\n```' }
  ]), {});
  const operators = extractTextOperators(bytes);
  const fontDocument = await PDFLib.PDFDocument.create();
  const helv = await fontDocument.embedFont(PDFLib.StandardFonts.Helvetica);
  operators.forEach((entries, pageIndex) => {
    const footer = entries.filter((entry) => /^Page \d+ of \d+$/.test(entry.text));
    assert.equal(footer.length, 1, `page ${pageIndex + 1}: exactly one page label`);
    const entry = footer[0];
    const width = helv.widthOfTextAtSize(entry.text, 8);
    assert.ok(entry.x >= 0 && entry.x + width <= 612 - 56,
      `page ${pageIndex + 1}: right footer must end at or before PAGE_W-MARGIN`);
    assert.ok(entry.y >= 0 && entry.y + 8 <= 48,
      `page ${pageIndex + 1}: footer text must stay inside footer band`);
  });
});

test('generator: semantic normal-text roles render across all themes and platform palettes', async () => {
  const themes = ['default', 'dark', 'platform', 'cinderace'];
  const platforms = ['claude', 'chatgpt', 'gemini', 'grok', 'deepseek', 'perplexity', 'qwen',
    'copilot', 'replika', 'kindroid', 'nomi', 'characterai', 'mistral', 'pi'];
  for (const exportTheme of themes) {
    for (const platform of platforms) {
      const bytes = await generator.generateConversationPdf(makeConversation([
        { role: 'user', content: '# Heading\nnormal [safe](https://fixture.test/safe)\n- list\n> quote\n`code`' },
        { role: 'assistant', content: 'assistant normal text' }
      ]), { exportTheme, platform });
      const parsed = await PDFLib.PDFDocument.load(bytes);
      assert.ok(parsed.getPageCount() >= 1, `${exportTheme}/${platform}`);
    }
  }
});

function testLuminance(hex) {
  const channels = [0, 1, 2].map((index) => {
    const value = parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function testContrast(first, second) {
  const a = testLuminance(first);
  const b = testLuminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('generator: computed link colors meet AA on each actual rendered surface', () => {
  const themes = require('../export-themes.js');
  for (const themeName of ['default', 'dark', 'cinderace']) {
    const theme = themes.resolve(themeName);
    for (const surface of [theme.userSurface, theme.assistantSurface, theme.researchSurface,
      theme.thinkingSurface, theme.attachmentSurface]) {
      assert.ok(testContrast(generator.chooseLinkColor(theme, surface, surface === theme.userSurface), surface) >= 4.5,
        `${themeName}/${surface}`);
    }
  }
  for (const platform of themes.knownPlatforms) {
    const theme = themes.resolve('platform', platform);
    for (const surface of [theme.userSurface, theme.assistantSurface, theme.researchSurface,
      theme.thinkingSurface, theme.attachmentSurface]) {
      assert.ok(testContrast(generator.chooseLinkColor(theme, surface, surface === theme.userSurface), surface) >= 4.5,
        `platform/${platform}/${surface}`);
    }
  }
});

test('generator: indented fenced-code openers derive the exact language token and keep code styling', async () => {
  for (const indentation of ['', ' ', '  ', '   ']) {
    const source = `${indentation}\`\`\`javascript extra-info\nconst indented_code = true;\n\`\`\``;
    assert.deepEqual(generator.parseContentBlocks(source), [
      { type: 'code', lines: ['const indented_code = true;'] }
    ], `${indentation.length} leading spaces`);
    const bytes = await generator.generateConversationPdf(makeConversation([
      { role: 'assistant', content: source }
    ]), {});
    const inspection = inspectPdf(bytes);
    assert.ok(inspection.streams.some((stream) =>
      /\/Courier-[^\s]+\s+9\.5\s+Tf/.test(stream)),
    `${indentation.length} leading spaces: code must use Courier styling`);
    assert.match(inspection.pageTexts.join('\n'), /javascript/,
      `${indentation.length} leading spaces: language label must be present`);
    assert.doesNotMatch(inspection.pageTexts.join('\n'), /```javascript/,
      `${indentation.length} leading spaces: fence must not leak into label`);
  }
});

test('generator: over-24 fenced-code language tokens are omitted without truncation', async () => {
  const overlongToken = 'javascript-token-name-that-exceeds-24';
  assert.ok(overlongToken.length > 24);
  const source = `   \`\`\`${overlongToken} extra-info\nconst overlong_code = true;\n\`\`\``;
  assert.deepEqual(generator.parseContentBlocks(source), [
    { type: 'code', lines: ['const overlong_code = true;'] }
  ]);
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'assistant', content: source }
  ]), {});
  const inspection = inspectPdf(bytes);
  const pageText = inspection.pageTexts.join('\n');
  assert.ok(inspection.streams.some((stream) =>
    /\/Courier-[^\s]+\s+9\.5\s+Tf/.test(stream)),
  'overlong-token code must keep Courier styling');
  assert.match(pageText, /\bCode\b/, 'overlong-token code must use the fallback label');
  assert.doesNotMatch(pageText, new RegExp(overlongToken),
    'the complete overlong token must not be emitted');
  assert.doesNotMatch(pageText, /javascript-token-name-that/,
    'a truncated language prefix must not be emitted');
});

test('generator: speaker labels keep their first content marker at a forced boundary', async () => {
  const filler = Array.from({ length: 90 }, (_, index) => 'BOUNDARY-FILLER-' + String(index).padStart(3, '0')).join('\n');
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: filler },
    { role: 'assistant', content: 'BOUNDARY-FIRST-CONTENT' }
  ]), {});
  const { pageTexts } = inspectPdf(bytes);
  const contentPage = pageTexts.findIndex((pageText) => pageText.includes('BOUNDARY-FIRST-CONTENT'));
  assert.ok(contentPage >= 0, 'forced-boundary content marker must be extractable');
  assert.match(pageTexts[contentPage], /Fixture Assistant/);
  assert.ok(!pageTexts.slice(0, contentPage).some((pageText) => pageText.includes('Fixture Assistant')),
    'the speaker label must move with the first content marker');
});

test('generator: keep-with-next covers each first authored content kind', async () => {
  const filler = Array.from({ length: 90 }, (_, index) => 'KIND-FILLER-' + String(index).padStart(3, '0')).join('\n');
  const cases = [
    { content: 'KIND-CONTENT-FIRST', marker: 'KIND-CONTENT-FIRST' },
    { thinking: 'KIND-THINKING-FIRST', marker: 'KIND-THINKING-FIRST', content: '' },
    { research: 'KIND-RESEARCH-FIRST', marker: 'KIND-RESEARCH-FIRST', content: '' },
    {
      attachments: [{ name: 'KIND-ATTACHMENT-FIRST', extractedContent: 'KIND-ATTACHMENT-BODY-FIRST' }],
      marker: 'KIND-ATTACHMENT-BODY-FIRST', content: ''
    },
    { content: '\n\n```\nKIND-CODE-FIRST\n```', marker: 'KIND-CODE-FIRST' }
  ];
  for (const fixture of cases) {
    const bytes = await generator.generateConversationPdf(makeConversation([
      { role: 'user', content: filler },
      Object.assign({ role: 'assistant' }, fixture)
    ]), {});
    const { pageTexts } = inspectPdf(bytes);
    const contentPage = pageTexts.findIndex((pageText) => pageText.includes(fixture.marker));
    assert.ok(contentPage >= 0, 'missing first-kind marker ' + fixture.marker);
    assert.match(pageTexts[contentPage], /Fixture Assistant/);
    assert.ok(!pageTexts.slice(0, contentPage).some((pageText) => pageText.includes('Fixture Assistant')),
      'the speaker label must move with ' + fixture.marker);
  }
});

test('generator: empty messages and empty fenced code do not leave speaker labels stranded', async () => {
  const filler = Array.from({ length: 90 }, (_, index) => 'EMPTY-FILLER-' + String(index).padStart(3, '0')).join('\n');
  for (const content of ['', '```\n```']) {
    const bytes = await generator.generateConversationPdf(makeConversation([
      { role: 'user', content: filler },
      { role: 'assistant', content },
      { role: 'user', content: 'AFTER-EMPTY-MESSAGE' }
    ]), {});
    const text = extractHexText(bytes);
    assert.doesNotMatch(text, /Fixture Assistant/);
    assert.match(text, /AFTER-EMPTY-MESSAGE/);
  }
});

test('generator: normal receipts stay with authored content for 17/18-message regressions', async () => {
  for (const count of [17, 18]) {
    const messages = Array.from({ length: count }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      content: 'REGRESSION-' + String(index).padStart(2, '0') + ' ' + 'dense authored content '.repeat(34)
    }));
    const bytes = await generator.generateConversationPdf(makeConversation(messages), {
      includeImages: true,
      fetchedImages: [{ messageIndex: 0, occurrenceId: 'regression-skip', error: 'fixture skip' }]
    });
    const inspection = inspectPdf(bytes);
    const lastPage = inspection.pageTexts.at(-1);
    assert.match(lastPage, new RegExp('REGRESSION-' + String(count - 1).padStart(2, '0')));
    assert.match(lastPage, /Generated by CinderACE/);
    assert.doesNotMatch(lastPage, /^Page \d+ of \d+$/);
  }
});

test('generator: many skip receipts use bounded dedicated receipt pages', async () => {
  const skipCount = 60;
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: 'MANY-SKIP-AUTHORED-CONTENT' }
  ]), {
    includeImages: true,
    fetchedImages: Array.from({ length: skipCount }, (_, index) => ({
      messageIndex: 0, occurrenceId: 'many-skip-' + index, error: 'fixture skip'
    }))
  });
  const { pageTexts } = inspectPdf(bytes);
  assert.ok(pageTexts.length <= 4, 'many skips must not explode authored pagination');
  const receiptPage = pageTexts.findIndex((pageText) => pageText.includes('Skipped: many-skip-'));
  assert.ok(receiptPage > 0, 'many skip receipt must be present after authored content');
  assert.ok(pageTexts.slice(receiptPage).every((pageText) => !pageText.includes('MANY-SKIP-AUTHORED-CONTENT')),
    'oversized receipt pages must be dedicated to generated receipt text');
  assert.ok(pageTexts.slice(receiptPage).some((pageText) => pageText.includes('Generated by CinderACE')),
    'dedicated receipt pages must retain the generator receipt');
  for (let pageIndex = 0; pageIndex < pageTexts.length; pageIndex++) {
    assert.match(pageTexts[pageIndex], new RegExp('Page ' + (pageIndex + 1) + ' of ' + pageTexts.length));
  }
});

test('generator: adapter-shaped exportDate metadata renders dates for current adapters', async () => {
  for (const [platform, exportDate] of [
    ['chatgpt', 'CHATGPT-EXPORT-DATE'],
    ['qwen', 'QWEN-EXPORT-DATE'],
    ['copilot', 'COPILOT-EXPORT-DATE'],
    ['deepseek', 'DEEPSEEK-EXPORT-DATE']
  ]) {
    const bytes = await generator.generateConversationPdf(makeConversation([
      { role: 'user', content: platform + '-DATE-ANCHOR' }
    ], { title: platform, platform, exportDate }), {});
    const text = extractHexText(bytes);
    assert.match(text, new RegExp('Date: ' + exportDate));
  }
});

test('generator: WinAnsi, emoji, math and box drawing glyphs produce a PDF; missing glyphs fail', async () => {
  const supported = 'café — “quotes” … €™ ñ ü';
  assert.equal(generator.findUnsupportedText(supported), null);
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: 'UNICODE-SUPPORTED ' + supported + ' 🔥 → ☢️ 😂 Ж ● ≈ ─ │ ╭ ╮ ╯ ╰' }
  ]), {});
  assert.equal(Buffer.from(bytes).subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(bytes.length > 100000, 'emoji outlines must be embedded for visible rendering');

  const monoBytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: 'Math and box drawing: ≈ ─ │ ├ └ ╭ ╮ ╯ ╰' }
  ]), {});
  assert.ok(monoBytes.length > 500000,
    'the full mono font must be embedded because fontkit subsets omit visible box drawing outlines');

  await assert.rejects(
    generator.generateConversationPdf(makeConversation([
      { role: 'user', content: 'UNICODE-UNSUPPORTED 你好' }
    ]), {}),
    (err) => /U\+4F60/.test(err.message) && /cannot encode/.test(err.message)
  );
});

test('bundled Unicode font engine and OFL fonts are pinned with their licenses', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const expected = {
    'fontkit.min.js': 'd8df561b9fba98e24f2e5130e40948809281bbbc55a20c412359f1a0a5eb35a6',
    'fonts/NotoSans-wdth-wght.ttf': 'bfb7bb691513f12e734dc346c03a03f784912432d7e3fa8e56efcf906fe86b3d',
    'fonts/NotoSansSymbols-wght.ttf': 'f7e7e04b4a24b6c78893d50cbfd2b2f6cae49617ab047bfef668d252adb128f7',
    'fonts/NotoSansSymbols2-Regular.ttf': '7d5fb73b7ca67a6798101741f5d280a3d016a56a197afcd4199dbb57b4b82a21',
    'fonts/NotoSansMono-wdth-wght.ttf': '2cb2adb378a8f574213e23df697050b83c54c27df465a2015552740b2769a081',
    'fonts/NotoEmoji-wght.ttf': 'de6c18832938afc99caf132b39d6a30a19bac7f2e812e28db2535b4608d27551'
  };
  for (const [file, hash] of Object.entries(expected)) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex'), hash, file);
  }
  assert.match(fs.readFileSync(path.join(root, 'fontkit.LICENSE.txt'), 'utf8'), /MIT License/);
  for (const file of ['NotoSans.OFL.txt', 'NotoSansSymbols.OFL.txt',
    'NotoSansSymbols2.OFL.txt', 'NotoSansMono.OFL.txt', 'NotoEmoji.OFL.txt']) {
    assert.match(fs.readFileSync(path.join(root, 'fonts', file), 'utf8'), /SIL OPEN FONT LICENSE Version 1\.1/);
  }
});

test('generator: unsupported generated media-skip Unicode fails before PDF creation', async () => {
  const originalCreate = PDFLib.PDFDocument.create;
  let createCalled = false;
  PDFLib.PDFDocument.create = async function () {
    createCalled = true;
    return originalCreate.apply(this, arguments);
  };
  try {
    await assert.rejects(
      generator.generateConversationPdf(makeConversation([
        { role: 'user', content: 'MEDIA-SKIP-UNICODE' }
      ]), {
        includeImages: true,
        fetchedImages: [{ messageIndex: 0, occurrenceId: 'unicode-skip', error: 'network failed 你' }]
      }),
      (err) => /generated media skip receipt/.test(err.message) && /U\+4F60/.test(err.message)
    );
  } finally {
    PDFLib.PDFDocument.create = originalCreate;
  }
  assert.equal(createCalled, false, 'generated skip Unicode must fail before PDFDocument.create');
});

test('generator: micro sign speaker label is preflighted exactly as drawn', async () => {
  const bytes = await generator.generateConversationPdf({
    metadata: { title: 'Micro Sign', platform: 'claude' },
    names: { user: 'µ', ai: 'Assistant' },
    messages: [{ role: 'user', content: 'MICRO-SIGN-ANCHOR' }]
  }, {});
  assert.equal(Buffer.from(bytes).subarray(0, 5).toString('ascii'), '%PDF-');
  assert.match(extractHexText(bytes), /MICRO-SIGN-ANCHOR/);
});

test('generator: a long ordered list item continues across pages without losing its marker or text', async () => {
  const firstItem = 'BEGIN-LONG-LIST ' + Array.from({ length: 1400 }, (_, index) => 'word' + index).join(' ') + ' END-LONG-LIST';
  const bytes = await generator.generateConversationPdf(makeConversation([{
    role: 'user', content: '1. ' + firstItem + '\n2. SECOND-LIST-ITEM'
  }]), {});
  const parsed = await PDFLib.PDFDocument.load(bytes);
  const text = extractHexText(bytes);
  assert.ok(parsed.getPageCount() > 1, 'one list item must continue onto another page');
  assert.ok(text.indexOf('BEGIN-LONG-LIST') >= 0);
  assert.ok(text.indexOf('END-LONG-LIST') > text.indexOf('BEGIN-LONG-LIST'));
  assert.ok(text.indexOf('SECOND-LIST-ITEM') > text.indexOf('END-LONG-LIST'));
  assert.equal((text.match(/\b1\./g) || []).length, 1, 'first ordered marker is drawn once');
  assert.equal((text.match(/\b2\./g) || []).length, 1, 'second ordered marker is drawn once');
});

test('generator: input bounds fail honestly instead of truncating', async () => {
  const huge = 'x'.repeat(generator.limits.MAX_CHARS_PER_TEXT + 1);
  await assert.rejects(
    generator.generateConversationPdf(makeConversation([{ role: 'user', content: huge }]), {}),
    /single field exceeds/
  );
  const tooMany = Array.from({ length: generator.limits.MAX_MESSAGES + 1 }, (_, i) => ({
    role: 'user', content: 'message-' + i
  }));
  await assert.rejects(
    generator.generateConversationPdf(makeConversation(tooMany), {}),
    /supports up to 5000/
  );
});

test('generator: bounded PNG/JPEG image path embeds safe image bytes', async () => {
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: 'IMAGE-ANCHOR', images: [{ type: 'uploaded', url: 'https://example.test/a.png' }] }
  ]), {
    includeImages: true,
    fetchedImages: [{ index: 0, type: 'image/png', base64: 'data:image/png;base64,' + PNG_BASE64 }]
  });
  const parsed = await PDFLib.PDFDocument.load(bytes);
  assert.ok(parsed.getPageCount() >= 1);
  assert.match(Buffer.from(bytes).toString('latin1'), /\/Subtype\s*\/Image/);
});

test('generator: image-only mapped message keeps speaker/media labels and embeds image', async () => {
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: '', images: [{ type: 'uploaded', url: 'https://example.test/image-only.png' }] }
  ]), {
    includeImages: true,
    fetchedImages: [{
      messageIndex: 0,
      kind: 'msg.images',
      occurrenceId: 'image-only:0',
      type: 'image/png',
      base64: 'data:image/png;base64,' + PNG_BASE64
    }]
  });
  const inspection = inspectPdf(bytes);
  const text = inspection.pageTexts.join('\n');
  assert.match(text, /Fixture User/);
  assert.match(text, /Message image/);
  assert.match(Buffer.from(bytes).toString('latin1'), /\/Subtype\s*\/Image/);
});

test('generator: legacy no-ID media is associated with its source event and rendered', async () => {
  const legacyRecord = {
    messageIndex: 0, attachmentIndex: 0, kind: 'msg.images', ordinal: 1,
    url: 'https://example.test/legacy.png', type: 'image/png',
    base64: 'data:image/png;base64,' + PNG_BASE64
  };
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: 'LEGACY-NO-ID-ANCHOR', images: [{ type: 'uploaded', url: legacyRecord.url }] }
  ]), {
    includeImages: true,
    mediaRecords: [Object.assign({}, legacyRecord)],
    fetchedImages: [Object.assign({}, legacyRecord)]
  });
  const text = extractHexText(bytes);
  assert.match(text, /Message image 1/, 'legacy media must have a planned/drawn label');
  assert.match(Buffer.from(bytes).toString('latin1'), /\/Subtype\s*\/Image/,
    'legacy media must remain an embedded image as well as searchable planned content');
});

test('generator: valid JPEG signature and dimensions are accepted and embedded', async () => {
  const media = generator.preflightMedia([{ messageIndex: 0, attachmentIndex: 0, kind: 'attachment.previewUrl', occurrenceId: 'jpeg:0', type: 'image/jpeg', base64: 'data:image/jpeg;base64,' + JPEG_BASE64 }]);
  assert.equal(media.skips.length, 0);
  assert.equal(media.images[0].width, 1);
  assert.equal(media.images[0].height, 1);
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: 'JPEG-ANCHOR' }
  ]), { includeImages: true, fetchedImages: [{ messageIndex: 0, attachmentIndex: 0, kind: 'attachment.previewUrl', occurrenceId: 'jpeg:0', type: 'image/jpeg', base64: 'data:image/jpeg;base64,' + JPEG_BASE64 }] });
  assert.equal(Buffer.from(bytes).subarray(0, 5).toString('ascii'), '%PDF-');
});

test('generator: explicit media records preserve duplicate URL occurrences and mapping fields', async () => {
  const records = [
    { messageIndex: 0, attachmentIndex: 0, kind: 'msg.images', url: 'https://same.test/image', occurrenceId: 'm0:first' },
    { messageIndex: 1, attachmentIndex: null, kind: 'msg.imageUrl', url: 'https://same.test/image', occurrenceId: 'm1:imageUrl' },
    { messageIndex: null, attachmentIndex: 0, kind: 'metadata.image', url: 'https://meta.test/image', occurrenceId: 'meta:0' }
  ];
  const dataUrl = 'data:image/png;base64,' + PNG_BASE64;
  const media = generator.preflightMedia(records.map((record) => Object.assign({}, record, {
    record, type: 'image/png', base64: dataUrl
  })));
  assert.equal(media.images.length, 3);
  assert.deepEqual(media.images.map((item) => item.occurrenceId), ['m0:first', 'm1:imageUrl', 'meta:0']);
  assert.deepEqual(media.images.map((item) => item.messageIndex), [0, 1, null]);
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: 'MEDIA-ONE' }, { role: 'assistant', content: 'MEDIA-TWO' }
  ]), { includeImages: true, fetchedImages: records.map((record) => Object.assign({}, record, {
    record, type: 'image/png', base64: dataUrl
  })) });
  assert.equal(Buffer.from(bytes).subarray(0, 5).toString('ascii'), '%PDF-');
});

test('generator: source-ordered media events retain standalone interleaving and skipped message anchors', async () => {
  const data = makeConversation([
    { role: 'user', content: 'TEXT-A' },
    { role: 'assistant', content: 'TEXT-C' },
    { role: 'user', content: 'TEXT-D' }
  ]);
  const records = [
    { messageIndex: 0, kind: 'msg.images', ordinal: 1, occurrenceId: 'a', url: 'https://fixture.test/a.png' },
    { messageIndex: null, kind: 'metadata.image', ordinal: 2, occurrenceId: 'meta', url: 'https://fixture.test/meta.png' },
    { messageIndex: 1, kind: 'msg.images', ordinal: 3, occurrenceId: 'skipped', url: 'https://fixture.test/skipped.png' },
    { messageIndex: 1, kind: 'msg.images', ordinal: 4, occurrenceId: 'c', url: 'https://fixture.test/c.png' },
    { messageIndex: 2, kind: 'msg.images', ordinal: 5, occurrenceId: 'd', url: 'https://fixture.test/d.png' }
  ];
  const fetchedImages = records.map((record) => Object.assign({}, record,
    record.occurrenceId === 'skipped'
      ? { error: 'fixture skip' }
      : { type: 'image/png', base64: 'data:image/png;base64,' + PNG_BASE64 }));
  const bytes = await generator.generateConversationPdf(data, {
    includeImages: true, fetchedImages, mediaRecords: records
  });
  const text = extractHexText(bytes);
  const markers = ['TEXT-A', 'Conversation image 2', 'TEXT-C', 'Message image 4', 'TEXT-D', 'Message image 5'];
  let previous = -1;
  markers.forEach((marker) => {
    const at = text.indexOf(marker);
    assert.ok(at >= 0, 'missing source-order marker ' + marker);
    assert.ok(at > previous, 'source order changed around ' + marker);
    previous = at;
  });
  assert.doesNotMatch(text, /Message image 3/);
  assert.match(Buffer.from(bytes).toString('latin1'), /\/Subtype\s*\/Image/);
});

test('generator: explicit plain-message anchors keep metadata after no-media messages', async () => {
  const records = [{ messageIndex: null, kind: 'metadata.image', ordinal: 1,
    occurrenceId: 'metadata-after-text', url: 'https://fixture.test/metadata.png' }];
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: 'PLAIN-MESSAGE-ONE' },
    { role: 'assistant', content: 'PLAIN-MESSAGE-TWO' }
  ]), {
    includeImages: true,
    mediaRecords: records,
    fetchedImages: [Object.assign({}, records[0], {
      type: 'image/png', base64: 'data:image/png;base64,' + PNG_BASE64
    })]
  });
  const text = extractHexText(bytes);
  assert.ok(text.indexOf('PLAIN-MESSAGE-ONE') < text.indexOf('PLAIN-MESSAGE-TWO'));
  assert.ok(text.indexOf('PLAIN-MESSAGE-TWO') < text.indexOf('Conversation image 1'),
    'metadata must remain after both plain messages');
});

test('generator: a message with all media skipped remains in source order without an image XObject', async () => {
  const records = [
    { messageIndex: 0, kind: 'msg.images', ordinal: 1, occurrenceId: 'skip-a', url: 'https://fixture.test/skip-a.png' },
    { messageIndex: null, kind: 'metadata.image', ordinal: 2, occurrenceId: 'meta-b', url: 'https://fixture.test/meta-b.png' },
    { messageIndex: 1, kind: 'msg.images', ordinal: 3, occurrenceId: 'skip-c', url: 'https://fixture.test/skip-c.png' }
  ];
  const bytes = await generator.generateConversationPdf(makeConversation([
    { role: 'user', content: 'ALL-SKIPPED-A' }, { role: 'assistant', content: 'ALL-SKIPPED-C' }
  ]), {
    includeImages: true,
    mediaRecords: records,
    fetchedImages: records.map((record) => record.occurrenceId === 'meta-b'
      ? Object.assign({}, record, { type: 'image/png', base64: 'data:image/png;base64,' + PNG_BASE64 })
      : Object.assign({}, record, { error: 'fixture skip' }))
  });
  const text = extractHexText(bytes);
  assert.ok(text.indexOf('ALL-SKIPPED-A') < text.indexOf('Conversation image 2'));
  assert.ok(text.indexOf('Conversation image 2') < text.indexOf('ALL-SKIPPED-C'));
  assert.doesNotMatch(text, /Message image [13]/);
  assert.ok((Buffer.from(bytes).toString('latin1').match(/\/Subtype\s*\/Image/g) || []).length > 0,
    'the valid standalone occurrence must retain its image XObject');
});

test('generator: MIME/signature/dimension checks reject unsafe image bytes', () => {
  const badSignature = generator.preflightMedia([{ messageIndex: 0, kind: 'msg.images', occurrenceId: 'bad', type: 'image/png', base64: 'data:image/png;base64,SGVsbG8=' }]);
  assert.match(badSignature.skips[0], /signature/);
  const mismatch = generator.preflightMedia([{ messageIndex: 0, kind: 'msg.images', occurrenceId: 'mismatch', type: 'image/jpeg', base64: 'data:image/png;base64,' + PNG_BASE64 }]);
  assert.match(mismatch.skips[0], /MIME/);
  const hugePngHeader = Uint8Array.from(Buffer.from(PNG_BASE64, 'base64'));
  hugePngHeader[16] = 0xFF; hugePngHeader[17] = 0xFF; hugePngHeader[18] = 0xFF; hugePngHeader[19] = 0xFF;
  repairPngChunkCrc(hugePngHeader, 'IHDR');
  const hugeDataUrl = 'data:image/png;base64,' + Buffer.from(hugePngHeader).toString('base64');
  const hugeDimensions = generator.preflightMedia([{ messageIndex: 0, kind: 'msg.images', occurrenceId: 'pixels', type: 'image/png', base64: hugeDataUrl }]);
  assert.match(hugeDimensions.skips[0], /pixel dimensions/);
});

test('generator: structurally incomplete or corrupt PNGs are skipped before embedding', async () => {
  for (const [label, bytes] of Object.entries(malformedPngFixtures())) {
    const dataUrl = 'data:image/png;base64,' + Buffer.from(bytes).toString('base64');
    const media = generator.preflightMedia([{
      messageIndex: 0, attachmentIndex: 0, kind: 'msg.images', occurrenceId: 'corrupt-' + label,
      type: 'image/png', base64: dataUrl
    }]);
    assert.equal(media.images.length, 0, label + ' must not be admitted to PDF media');
    assert.equal(media.skips.length, 1, label + ' must produce a skip receipt');
  }

  const headerOnlyUrl = 'data:image/png;base64,' + Buffer.from(malformedPngFixtures().headerOnly).toString('base64');
  const bytes = await generator.generateConversationPdf(makeConversation([{ role: 'user', content: 'CORRUPT-IMAGE' }]), {
    includeImages: true,
    fetchedImages: [{
      messageIndex: 0, attachmentIndex: 0, kind: 'msg.images', occurrenceId: 'corrupt-header',
      type: 'image/png', base64: headerOnlyUrl
    }]
  });
  assert.equal(Buffer.from(bytes).subarray(0, 5).toString('ascii'), '%PDF-');
  assert.doesNotMatch(Buffer.from(bytes).toString('latin1'), /\/Subtype\s*\/Image/,
    'skipped corrupt media must never be embedded in the PDF');
});

test('generator: dangerous/unsupported and oversized media are bounded/skipped', () => {
  const oversized = { index: 0, type: 'image/png', base64: 'data:image/png;base64,' + 'A'.repeat(generator.limits.MAX_IMAGE_BYTES * 2) };
  const webp = { index: 1, type: 'image/webp', base64: 'data:image/webp;base64,AAAA' };
  const media = generator.preflightMedia([oversized, webp]);
  assert.equal(media.images.length, 0);
  assert.equal(media.skips.length, 2);
  const many = Array.from({ length: generator.limits.MAX_PDF_IMAGES + 1 }, (_, index) => ({
    index, type: 'image/png', base64: 'data:image/png;base64,' + PNG_BASE64
  }));
  const bounded = generator.preflightMedia(many);
  assert.equal(bounded.images.length, generator.limits.MAX_PDF_IMAGES);
  assert.ok(bounded.skips.some((reason) => /image-per-PDF bound/.test(reason)));
});

test('generator: filename is normal, sanitized, .pdf and collision-safe', () => {
  const now = new Date('2026-09-12T15:04:08.123Z');
  const first = generator.buildPdfFilename({ title: 'My: Thread / 123' }, {}, now);
  const second = generator.buildPdfFilename({ title: 'My: Thread / 123' }, {}, now);
  assert.match(first, /^My__Thread___123_2026-09-12_110408123_[a-z0-9]+\.pdf$/);
  assert.match(second, /\.pdf$/);
  assert.notEqual(first, second);
});
