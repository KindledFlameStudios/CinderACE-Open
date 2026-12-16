'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadClassicScript, loadClassicBundle, evalInContext, REPO_ROOT } = require('./helpers/load-classic.js');

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = Uint8Array.from(Buffer.from(PNG_BASE64, 'base64'));
const PNG_2X2_BYTES = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFUlEQVR4nGNMaFjwn4GBgYEJRIAwACXoAoMZDOdfAAAAAElFTkSuQmCC', 'base64'));
const JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAH/AP/EABQQAQAAAAAAAAAAAAAAAAAAACD/2gAIAQEAAQUCkf/EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQMBAT8Bqf/EABQRAQAAAAAAAAAAAAAAAAAAABD/2gAIAQIBAT8Bqf/EABQQAQAAAAAAAAAAAAAAAAAAACD/2gAIAQEABj8Ckf/Z';
const JPEG_BYTES = Uint8Array.from(Buffer.from(JPEG_BASE64, 'base64'));
const WEBP_BYTES = Uint8Array.from(Buffer.from(
  'UklGRjgAAABXRUJQVlA4ICwAAADQAQCdASoCAAIAAMASJYgCdLoB+AADsAD+4uC/8s+fw2dTn/yC5YXXEYAAAA==', 'base64'));

function headers(values) {
  const normalized = Object.fromEntries(Object.entries(values || {}).map(([key, value]) => [key.toLowerCase(), String(value)]));
  return { get(name) { return normalized[String(name).toLowerCase()] ?? null; } };
}

function streamedResponse(bytes, options = {}) {
  const chunks = options.chunks || [bytes];
  let cursor = 0;
  const state = options.state || {};
  state.reads = state.reads || 0;
  state.cancels = state.cancels || 0;
  return {
    ok: true,
    status: 200,
    headers: headers({
      'content-type': options.contentType || 'image/png',
      ...(options.contentLength === undefined ? {} : { 'content-length': options.contentLength })
    }),
    body: {
      getReader() {
        return {
          async read() {
            state.reads++;
            if (cursor >= chunks.length) return { done: true };
            return { done: false, value: chunks[cursor++] };
          },
          cancel() { state.cancels++; return Promise.resolve(); },
          releaseLock() {}
        };
      }
    }
  };
}

function loadMedia(fetchImpl, extraGlobals = {}) {
  return loadClassicScript('media-fetch.js', {
    fetch: fetchImpl,
    btoa,
    AbortController,
    ...extraGlobals
  }).sandbox.CinderACEMediaFetch;
}

function webpLosslessHeader(width, height) {
  const packed = (((height - 1) << 14) | (width - 1)) >>> 0;
  const payload = Uint8Array.of(0x2f, packed & 0xff, (packed >>> 8) & 0xff,
    (packed >>> 16) & 0xff, (packed >>> 24) & 0xff);
  const bytes = new Uint8Array(12 + 8 + payload.length + 1);
  bytes.set(Buffer.from('RIFF'), 0);
  new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true);
  bytes.set(Buffer.from('WEBPVP8L'), 8);
  new DataView(bytes.buffer).setUint32(16, payload.length, true);
  bytes.set(payload, 20);
  bytes[25] = 0;
  return bytes;
}

function webpAnimatedHeader() {
  const chunk = (name, data) => {
    const result = new Uint8Array(8 + data.length + (data.length & 1));
    result.set(Buffer.from(name), 0);
    new DataView(result.buffer).setUint32(4, data.length, true);
    result.set(data, 8);
    return result;
  };
  const extended = Uint8Array.of(0x02, 0, 0, 0, 1, 0, 0, 1, 0, 0);
  const chunks = [chunk('VP8X', extended), chunk('ANIM', new Uint8Array(6)),
    chunk('ANMF', new Uint8Array(16))];
  const bytes = new Uint8Array(12 + chunks.reduce((sum, part) => sum + part.length, 0));
  bytes.set(Buffer.from('RIFF'), 0);
  new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true);
  bytes.set(Buffer.from('WEBP'), 8);
  let offset = 12;
  for (const part of chunks) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}

function mockNativeWebpDecoder(outputBytes = PNG_BYTES, dimensions = { width: 2, height: 2 }) {
  const state = { decodeCalls: 0, encodeCalls: 0, closes: 0, drawn: null, canvas: null, outputType: null };
  class MockOffscreenCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.context = { drawImage(_bitmap, x, y, drawWidth, drawHeight) {
        state.drawn = { x, y, width: drawWidth, height: drawHeight };
      } };
      state.canvas = this;
    }
    getContext(kind) { return kind === '2d' ? this.context : null; }
    async convertToBlob(options) {
      state.encodeCalls++;
      state.outputType = options.type;
      return new Blob([outputBytes], { type: options.type });
    }
  }
  return {
    state,
    globals: {
      createImageBitmap: async () => {
        state.decodeCalls++;
        return { ...dimensions, close() { state.closes++; } };
      },
      OffscreenCanvas: MockOffscreenCanvas,
      setTimeout,
      clearTimeout
    }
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
  const headerOnly = PNG_BYTES.slice(0, 24);
  const truncated = PNG_BYTES.slice(0, -1);
  const badLength = Uint8Array.from(PNG_BYTES);
  const idat = pngChunkOffset(badLength, 'IDAT');
  badLength[idat.offset] = 0xff;
  badLength[idat.offset + 1] = 0xff;
  badLength[idat.offset + 2] = 0xff;
  badLength[idat.offset + 3] = 0xff;
  const badCrc = Uint8Array.from(PNG_BYTES);
  const crcOffset = idat.offset + 8 + idat.length;
  badCrc[crcOffset] ^= 0x01;
  const missingIend = PNG_BYTES.slice(0, -12);
  return { headerOnly, truncated, badLength, badCrc, missingIend };
}

test('media bridge: bounded concurrency, URL cap, and explicit occurrence mapping', async () => {
  const state = { active: 0, maxActive: 0, calls: [] };
  const media = loadMedia(async (url) => {
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    state.calls.push(url);
    const response = streamedResponse(PNG_BYTES);
    const originalReader = response.body.getReader;
    response.body.getReader = () => {
      const reader = originalReader();
      const originalRead = reader.read;
      reader.read = async () => {
        const part = await originalRead();
        if (part.done) state.active--;
        return part;
      };
      return reader;
    };
    return response;
  });
  const records = Array.from({ length: 5 }, (_, index) => ({
    messageIndex: index,
    attachmentIndex: 0,
    kind: 'msg.images',
    occurrenceId: 'occ-' + index,
    url: 'https://media.test/same.png'
  }));
  const results = await media.fetchImageRecordsBounded(records, {
    maxUrls: 3,
    maxConcurrency: 2,
    maxBytes: 1024,
    maxTotalBytes: 4096
  });
  assert.equal(state.calls.length, 3, 'URL cap must apply before fetch dispatch');
  assert.ok(state.maxActive <= 2, 'bridge concurrency must be bounded');
  assert.equal(results.length, 5, 'over-cap occurrences need explicit skip results');
  assert.equal(results[0].occurrenceId, 'occ-0');
  assert.equal(results[0].messageIndex, 0);
  assert.equal(results[0].attachmentIndex, 0);
  assert.match(results[3].error, /URL count bound/);
  assert.match(results[4].error, /URL count bound/);
  assert.ok(results.slice(0, 3).every((result) => result.base64.startsWith('data:image/png;base64,')));
});

test('media bridge: Content-Length rejects before body read and stream overflow cancels', async () => {
  const headerState = { reads: 0 };
  const headerMedia = loadMedia(async () => streamedResponse(PNG_BYTES, {
    contentLength: 2048,
    state: headerState
  }));
  const headerResult = await headerMedia.fetchImageRecordsBounded([
    { url: 'https://media.test/large.png', occurrenceId: 'header-large' }
  ], { maxBytes: 1024, maxTotalBytes: 4096 });
  assert.match(headerResult[0].error, /byte budget/);
  assert.equal(headerState.reads, 0, 'known oversized responses must not start body reads');

  const streamState = {};
  const streamMedia = loadMedia(async () => streamedResponse(PNG_BYTES, {
    chunks: [Uint8Array.from([1, 2, 3]), Uint8Array.from([4, 5, 6])],
    state: streamState
  }));
  const streamResult = await streamMedia.fetchImageRecordsBounded([
    { url: 'https://media.test/stream-large.png', occurrenceId: 'stream-large' }
  ], { maxBytes: 4, maxTotalBytes: 20 });
  assert.match(streamResult[0].error, /per-image byte bound/);
  assert.ok(streamState.cancels >= 1, 'stream overflow must cancel the reader');
  assert.equal(streamResult[0].base64, undefined, 'overflow must not produce base64');
});

test('media bridge: shared total budget and no-stream path fail closed', async () => {
  const states = [];
  const media = loadMedia(async () => {
    const state = {};
    states.push(state);
    return streamedResponse(PNG_BYTES, { state });
  });
  const results = await media.fetchImageRecordsBounded([
    { url: 'https://media.test/a.png', occurrenceId: 'total-a' },
    { url: 'https://media.test/b.png', occurrenceId: 'total-b' },
    { url: 'https://media.test/c.png', occurrenceId: 'total-c' }
  ], { maxConcurrency: 2, maxBytes: PNG_BYTES.length, maxTotalBytes: PNG_BYTES.length * 2 });
  assert.equal(results.length, 3);
  assert.equal(results.filter((result) => !result.error).length, 2);
  assert.ok(results.some((result) => /total media.*budget|budget exhausted/.test(result.error || '')));
  assert.ok(states.length <= 2, 'total budget must not dispatch a third concurrent fetch');

  const noStreamMedia = loadMedia(async () => ({
    ok: true,
    status: 200,
    headers: headers({ 'content-type': 'image/png', 'content-length': PNG_BYTES.length }),
    body: null,
    blob() { throw new Error('blob fallback must not be used'); }
  }));
  const noStreamResult = await noStreamMedia.fetchImageRecordsBounded([
    { url: 'https://media.test/no-stream.png', occurrenceId: 'no-stream' }
  ]);
  assert.match(noStreamResult[0].error, /readable response streams unavailable/);
});

test('media bridge: MIME, signature, and pixel bounds are explicit skips', async () => {
  const badMimeMedia = loadMedia(async () => streamedResponse(PNG_BYTES, { contentType: 'text/html' }));
  const badMime = await badMimeMedia.fetchImageRecordsBounded([
    { url: 'https://media.test/not-image', occurrenceId: 'bad-mime' }
  ]);
  assert.match(badMime[0].error, /unsupported image MIME/);

  const corruptMedia = loadMedia(async () => streamedResponse(Uint8Array.from([1, 2, 3, 4]), { contentType: 'image/png' }));
  const corrupt = await corruptMedia.fetchImageRecordsBounded([
    { url: 'https://media.test/corrupt.png', occurrenceId: 'corrupt' }
  ]);
  assert.match(corrupt[0].error, /corrupt PNG\/JPEG signature/);

  const huge = Uint8Array.from(PNG_BYTES);
  huge[16] = 0xff; huge[17] = 0xff; huge[18] = 0xff; huge[19] = 0xff;
  repairPngChunkCrc(huge, 'IHDR');
  const pixelMedia = loadMedia(async () => streamedResponse(huge));
  const pixel = await pixelMedia.fetchImageRecordsBounded([
    { url: 'https://media.test/huge.png', occurrenceId: 'huge-pixels' }
  ]);
  assert.match(pixel[0].error, /pixel dimensions/);
});

test('media bridge: complete PNG structure and CRCs are required before acceptance', async () => {
  const malformed = malformedPngFixtures();
  for (const [label, bytes] of Object.entries(malformed)) {
    const media = loadMedia(async () => streamedResponse(bytes, { contentType: 'image/png' }));
    const result = await media.fetchImageRecordsBounded([
      { url: 'https://media.test/' + label + '.png', occurrenceId: 'png-' + label }
    ]);
    assert.match(result[0].error, /corrupt PNG\/JPEG signature|dimensions|budget/, label + ' must be rejected');
    assert.equal(result[0].base64, undefined, label + ' must not produce base64');
  }

  const validPng = await loadMedia(async () => streamedResponse(PNG_BYTES, { contentType: 'image/png' }))
    .fetchImageRecordsBounded([{ url: 'https://media.test/valid.png', occurrenceId: 'valid-png' }]);
  assert.equal(validPng[0].error, undefined);
  assert.equal(validPng[0].type, 'image/png');
  assert.equal(validPng[0].width, 1);
  assert.equal(validPng[0].height, 1);

  const validJpeg = await loadMedia(async () => streamedResponse(JPEG_BYTES, { contentType: 'image/jpeg' }))
    .fetchImageRecordsBounded([{ url: 'https://media.test/valid.jpg', occurrenceId: 'valid-jpeg' }]);
  assert.equal(validJpeg[0].error, undefined);
  assert.equal(validJpeg[0].type, 'image/jpeg');
  assert.equal(validJpeg[0].width, 1);
  assert.equal(validJpeg[0].height, 1);
});

test('media bridge normalizes bounded WebP to occurrence-preserving PNG', async () => {
  const decoder = mockNativeWebpDecoder(PNG_2X2_BYTES);
  let request;
  const media = loadMedia(async (url, options) => {
    request = { url, options };
    return streamedResponse(WEBP_BYTES, { contentType: 'image/webp' });
  }, decoder.globals);
  const record = { url: 'https://media.test/neutral.webp', occurrenceId: 'webp-occ-1',
    messageIndex: 12, attachmentIndex: 3, kind: 'msg.images', ordinal: 8 };
  const result = await media.fetchImageRecordsBounded([record], {
    maxBytes: 4096, maxTotalBytes: WEBP_BYTES.length + PNG_2X2_BYTES.length,
    maxWidth: 8, maxHeight: 8, maxPixels: 64
  });

  assert.equal(request.options.credentials, 'omit');
  assert.equal(result[0].error, undefined);
  assert.equal(result[0].occurrenceId, record.occurrenceId);
  assert.equal(result[0].messageIndex, record.messageIndex);
  assert.equal(result[0].attachmentIndex, record.attachmentIndex);
  assert.equal(result[0].kind, record.kind);
  assert.equal(result[0].ordinal, record.ordinal);
  assert.equal(result[0].sourceType, 'image/webp');
  assert.equal(result[0].sourceSize, WEBP_BYTES.length);
  assert.equal(result[0].bytesConsumed, WEBP_BYTES.length + PNG_2X2_BYTES.length);
  assert.equal(result[0].type, 'image/png');
  assert.equal(result[0].size, PNG_2X2_BYTES.length);
  assert.equal(result[0].width, 2);
  assert.equal(result[0].height, 2);
  assert.ok(result[0].base64.startsWith('data:image/png;base64,'));
  assert.deepEqual(Buffer.from(result[0].base64.split(',')[1], 'base64'), Buffer.from(PNG_2X2_BYTES));
  assert.deepEqual({ ...media.validateImageBytes(PNG_2X2_BYTES, 'image/png') }, {
    type: 'image/png', width: 2, height: 2
  });
  assert.equal(decoder.state.decodeCalls, 1);
  assert.equal(decoder.state.outputType, 'image/png');
  assert.deepEqual(decoder.state.drawn, { x: 0, y: 0, width: 2, height: 2 });
  assert.equal(decoder.state.closes, 1);
  assert.equal(decoder.state.canvas.width, 0, 'temporary canvas is cleared after encoding');
  assert.equal(decoder.state.canvas.height, 0, 'temporary canvas is cleared after encoding');

  const dataMedia = loadMedia(async () => { throw new Error('data URL must not make a network request'); }, decoder.globals);
  const dataResult = await dataMedia.fetchImageRecordsBounded([{
    url: 'data:image/webp;base64,' + Buffer.from(WEBP_BYTES).toString('base64'),
    occurrenceId: 'webp-data-occ'
  }], { maxBytes: 4096, maxTotalBytes: 4096, maxWidth: 8, maxHeight: 8, maxPixels: 64 });
  assert.equal(dataResult[0].error, undefined);
  assert.equal(dataResult[0].occurrenceId, 'webp-data-occ');
  assert.equal(dataResult[0].type, 'image/png');
});

test('media bridge rejects corrupt, animated, oversized and over-budget WebP before output', async () => {
  const oversizedWebp = webpLosslessHeader(128, 2);
  const corruptWebp = WEBP_BYTES.slice(0, -1);
  const animatedWebp = webpAnimatedHeader();
  const decoder = mockNativeWebpDecoder(PNG_2X2_BYTES);
  const media = loadMedia(async (url) => streamedResponse(
    url.includes('oversized') ? oversizedWebp : url.includes('animated') ? animatedWebp : corruptWebp,
    { contentType: 'image/webp' }), decoder.globals);
  const results = await media.fetchImageRecordsBounded([
    { url: 'https://media.test/corrupt.webp', occurrenceId: 'corrupt-webp' },
    { url: 'https://media.test/oversized.webp', occurrenceId: 'oversized-webp' },
    { url: 'https://media.test/animated.webp', occurrenceId: 'animated-webp' }
  ], { maxBytes: 4096, maxTotalBytes: 8192, maxWidth: 64, maxHeight: 64, maxPixels: 4096 });
  assert.match(results[0].error, /WebP/);
  assert.match(results[1].error, /pixel dimensions/);
  assert.match(results[2].error, /animated WebP/);
  assert.equal(results[0].bytesConsumed, WEBP_BYTES.length - 1, 'container failures account for consumed source bytes');
  assert.ok(results.every((result) => result.base64 === undefined));
  assert.equal(decoder.state.decodeCalls, 0, 'container and pixel limits are checked before native decode');
  assert.deepEqual({ ...media.validateWebpContainer(WEBP_BYTES) }, { width: 2, height: 2 });
  assert.throws(() => media.validateWebpContainer(animatedWebp), /animated WebP/);

  const outputTooLarge = mockNativeWebpDecoder(new Uint8Array(1024));
  const boundedMedia = loadMedia(async () => streamedResponse(WEBP_BYTES, { contentType: 'image/webp' }), outputTooLarge.globals);
  const bounded = await boundedMedia.fetchImageRecordsBounded([
    { url: 'https://media.test/expand.webp', occurrenceId: 'expanded-too-large' }
  ], { maxBytes: 512, maxTotalBytes: 2048, maxWidth: 8, maxHeight: 8, maxPixels: 64 });
  assert.match(bounded[0].error, /normalized PNG exceeds the per-image byte bound/);
  assert.equal(bounded[0].bytesConsumed, WEBP_BYTES.length + 1024,
    'per-image output failures account for emitted PNG bytes as well as input');
  assert.equal(bounded[0].base64, undefined);
  assert.equal(outputTooLarge.state.closes, 1, 'decoded bitmap is closed when output bounds reject');
  assert.equal(outputTooLarge.state.canvas.width, 0, 'temporary canvas is cleared after rejection');

  const totalOutput = mockNativeWebpDecoder(PNG_2X2_BYTES);
  let totalFetchCalls = 0;
  const totalMedia = loadMedia(async () => {
    totalFetchCalls++;
    return streamedResponse(WEBP_BYTES, { contentType: 'image/webp' });
  }, totalOutput.globals);
  const totalResults = await totalMedia.fetchImageRecordsBounded([
    { url: 'https://media.test/total-first.webp', occurrenceId: 'total-first-webp' },
    { url: 'https://media.test/total-second.webp', occurrenceId: 'total-second-webp' }
  ], { maxUrls: 2, maxConcurrency: 1, maxBytes: 4096,
    maxTotalBytes: WEBP_BYTES.length + PNG_2X2_BYTES.length - 1, maxWidth: 8, maxHeight: 8, maxPixels: 64 });
  assert.match(totalResults[0].error, /normalized PNG exceeds the total media byte budget/);
  assert.equal(totalResults[0].bytesConsumed, WEBP_BYTES.length + PNG_2X2_BYTES.length);
  assert.match(totalResults[1].error, /WebP native operation timed out|total media budget exhausted/);
  assert.equal(totalResults[1].bytesConsumed, 0);
  assert.equal(totalFetchCalls, 1, 'normalized-output total overflow stops subsequent records');

  const corruptOutput = mockNativeWebpDecoder(Uint8Array.of(1, 2, 3, 4));
  const corruptOutputMedia = loadMedia(async () => streamedResponse(WEBP_BYTES, { contentType: 'image/webp' }), corruptOutput.globals);
  const corruptNormalized = await corruptOutputMedia.fetchImageRecordsBounded([
    { url: 'https://media.test/corrupt-output.webp', occurrenceId: 'corrupt-normalized-png' }
  ], { maxBytes: 4096, maxTotalBytes: 8192, maxWidth: 8, maxHeight: 8, maxPixels: 64 });
  assert.match(corruptNormalized[0].error, /corrupt PNG\/JPEG signature/);
  assert.equal(corruptNormalized[0].base64, undefined);
  assert.equal(corruptNormalized[0].bytesConsumed, WEBP_BYTES.length + 4);
  assert.equal(corruptOutput.state.closes, 1, 'decoded bitmap closes when normalized bytes fail validation');
  assert.equal(corruptOutput.state.canvas.width, 0, 'temporary canvas clears after normalized-byte rejection');

  const wrongBitmapSize = mockNativeWebpDecoder(PNG_2X2_BYTES, { width: 1, height: 2 });
  const wrongBitmapMedia = loadMedia(async () => streamedResponse(WEBP_BYTES, { contentType: 'image/webp' }), wrongBitmapSize.globals);
  const wrongBitmap = await wrongBitmapMedia.fetchImageRecordsBounded([
    { url: 'https://media.test/wrong-bitmap-size.webp', occurrenceId: 'wrong-bitmap-size' }
  ], { maxBytes: 4096, maxTotalBytes: 8192, maxWidth: 8, maxHeight: 8, maxPixels: 64 });
  assert.match(wrongBitmap[0].error, /decoded WebP dimensions/);
  assert.equal(wrongBitmap[0].base64, undefined);
  assert.equal(wrongBitmap[0].bytesConsumed, WEBP_BYTES.length);
  assert.equal(wrongBitmapSize.state.closes, 1, 'bitmap dimensions are checked before canvas allocation and the bitmap closes');
  assert.equal(wrongBitmapSize.state.canvas, null);

  const wrongPngSize = mockNativeWebpDecoder(PNG_BYTES);
  const wrongPngMedia = loadMedia(async () => streamedResponse(WEBP_BYTES, { contentType: 'image/webp' }), wrongPngSize.globals);
  const wrongPng = await wrongPngMedia.fetchImageRecordsBounded([
    { url: 'https://media.test/wrong-png-size.webp', occurrenceId: 'wrong-png-size' }
  ], { maxBytes: 4096, maxTotalBytes: 8192, maxWidth: 8, maxHeight: 8, maxPixels: 64 });
  assert.match(wrongPng[0].error, /normalized PNG dimensions/);
  assert.equal(wrongPng[0].base64, undefined);
  assert.equal(wrongPng[0].bytesConsumed, WEBP_BYTES.length + PNG_BYTES.length);
  assert.equal(wrongPngSize.state.closes, 1);
  assert.equal(wrongPngSize.state.canvas.width, 0);
});

test('media bridge applies a decode timeout and closes a late WebP bitmap', async () => {
  let resolveDecode;
  let lateCloses = 0;
  let decodeCalls = 0;
  class MockCanvas {
    constructor(width, height) { this.width = width; this.height = height; }
    getContext() { return { drawImage() {} }; }
    async convertToBlob() { return new Blob([PNG_2X2_BYTES], { type: 'image/png' }); }
  }
  const media = loadMedia(async () => streamedResponse(WEBP_BYTES, { contentType: 'image/webp' }), {
    createImageBitmap() {
      decodeCalls++;
      if (decodeCalls === 1) return new Promise((resolve) => { resolveDecode = resolve; });
      return Promise.resolve({ width: 2, height: 2, close() { lateCloses++; } });
    },
    OffscreenCanvas: MockCanvas,
    setTimeout,
    clearTimeout
  });
  const resultPromise = media.fetchImageRecordsBounded([
    { url: 'https://media.test/slow.webp', occurrenceId: 'slow-webp' },
    { url: 'https://media.test/never-start-2.webp', occurrenceId: 'never-start-2' },
    { url: 'https://media.test/never-start-3.webp', occurrenceId: 'never-start-3' }
  ], { decodeTimeoutMs: 10, maxConcurrency: 1, maxBytes: 4096, maxTotalBytes: 8192,
    maxWidth: 8, maxHeight: 8, maxPixels: 64 });
  const result = await resultPromise;
  assert.match(result[0].error, /WebP decoding exceeded.*time bound/);
  assert.equal(result[0].base64, undefined);
  assert.equal(result[0].bytesConsumed, WEBP_BYTES.length, 'timeout still reports consumed source bytes');
  assert.ok(result[1].error && result[2].error, 'a timed-out batch skips later records');
  assert.equal(decodeCalls, 1, 'a timed-out native decode aborts later records in the same batch');

  const nextBatch = await media.fetchImageRecordsBounded([
    { url: 'https://media.test/while-native-decode-pending.webp', occurrenceId: 'while-pending' }
  ], { decodeTimeoutMs: 10, maxConcurrency: 1, maxBytes: 4096, maxTotalBytes: 8192,
    maxWidth: 8, maxHeight: 8, maxPixels: 64 });
  assert.match(nextBatch[0].error, /paused until timed-out work settles/);
  assert.equal(nextBatch[0].bytesConsumed, WEBP_BYTES.length);
  assert.equal(decodeCalls, 1, 'a later FETCH_IMAGES call cannot start another decode while the timed-out native work remains pending');

  resolveDecode({ width: 2, height: 2, close() { lateCloses++; } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(lateCloses, 1, 'a bitmap resolving after timeout is closed immediately');
  const recovered = await media.fetchImageRecordsBounded([
    { url: 'https://media.test/after-native-decode-settles.webp', occurrenceId: 'after-settlement' }
  ], { decodeTimeoutMs: 1000, maxConcurrency: 1, maxBytes: 4096, maxTotalBytes: 8192,
    maxWidth: 8, maxHeight: 8, maxPixels: 64 });
  assert.equal(recovered[0].error, undefined, 'native capacity is released after late settlement');
  assert.equal(recovered[0].type, 'image/png');
  assert.equal(decodeCalls, 2);
  assert.equal(lateCloses, 2, 'successful bitmap is also closed after normalization');
});

test('Gemini bridge: forwards bounded records and all media limits to FETCH_IMAGES_BG', async () => {
  let listener;
  let forwarded;
  const chrome = {
    runtime: {
      onMessage: { addListener(fn) { listener = fn; } },
      sendMessage(message, callback) { forwarded = message; callback({ images: [] }); }
    }
  };
  const loaded = loadClassicScript('gemini-scraper.js', { chrome });
  assert.ok(loaded.sandbox, 'Gemini bridge must load');
  const response = await new Promise((resolve) => {
    listener({
      command: 'FETCH_IMAGES',
      records: [{ url: 'https://media.test/gemini.png', occurrenceId: 'gemini-occ', messageIndex: 4, attachmentIndex: 2, kind: 'attachment.previewUrl' }],
      urls: ['https://media.test/gemini.png'],
      maxUrls: 7,
      maxConcurrency: 2,
      maxBytes: 1024,
      maxTotalBytes: 2048,
      maxWidth: 64,
      maxHeight: 64,
      maxPixels: 4096
    }, {}, resolve);
  });
  assert.deepEqual(response, { images: [] });
  assert.deepEqual(forwarded.records[0], {
    url: 'https://media.test/gemini.png',
    occurrenceId: 'gemini-occ',
    messageIndex: 4,
    attachmentIndex: 2,
    kind: 'attachment.previewUrl'
  });
  assert.equal(forwarded.maxConcurrency, 2);
  assert.equal(forwarded.maxTotalBytes, 2048);
  assert.equal(forwarded.maxPixels, 4096);
});

test('background media path: uses shared bounded bridge and no blob/FileReader fallback', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'background.js'), 'utf8');
  const branch = source.slice(source.indexOf("message.command === 'FETCH_IMAGES_BG'"),
    source.indexOf("message.command === 'SET_SIDE_PANEL_MODE'"));
  assert.match(source, /importScripts\('media-fetch\.js'(?:,|\))/,
    'media-fetch.js must remain the first shared background import');
  assert.match(branch, /CinderACEMediaFetch\.fetchImageRecordsBounded/);
  assert.doesNotMatch(branch, /\.blob\(\)|FileReader|Promise\.all\(urls/);
});

test('media bridge omits credentials for arbitrary HTTPS media URLs', async () => {
  let request;
  const media = await loadMedia(async (url, options) => {
    request = { url, options };
    return streamedResponse(JPEG_BYTES, { contentType: 'image/jpeg' });
  });
  const result = await media.fetchImageRecordsBounded([
    { url: 'https://foreign.example/image.jpg', occurrenceId: 'foreign' }
  ], { maxUrls: 1, maxConcurrency: 1, maxBytes: 4096, maxTotalBytes: 4096,
    maxWidth: 64, maxHeight: 64, maxPixels: 4096 });
  assert.equal(request.options.credentials, 'omit');
  assert.equal(result[0].error, undefined);
});

test('JPEG preflight rejects unsupported component counts and malformed scan termination', async () => {
  const media = await loadMedia(async () => streamedResponse(JPEG_BYTES, { contentType: 'image/jpeg' }));
  const unsupported = Uint8Array.from(JPEG_BYTES);
  let sof = -1;
  for (let index = 2; index + 9 < unsupported.length; index++) {
    if (unsupported[index] === 0xff && [0xc0, 0xc1, 0xc2, 0xc3].includes(unsupported[index + 1])) {
      sof = index;
      break;
    }
  }
  assert.ok(sof >= 0);
  unsupported[sof + 9] = 4;
  assert.throws(() => media.validateImageBytes(unsupported, 'image/jpeg', {
    maxBytes: 4096, maxTotalBytes: 4096, maxWidth: 64, maxHeight: 64, maxPixels: 4096
  }), /scan structure|component count|malformed|corrupt/i);
  const malformed = JPEG_BYTES.slice(0, -2);
  assert.throws(() => media.validateImageBytes(malformed, 'image/jpeg', {
    maxBytes: 4096, maxTotalBytes: 4096, maxWidth: 64, maxHeight: 64, maxPixels: 4096
  }), /scan structure|component count|malformed|corrupt/i);
  assert.doesNotThrow(() => media.validateImageBytes(JPEG_BYTES, 'image/jpeg', {
    maxBytes: 4096, maxTotalBytes: 4096, maxWidth: 64, maxHeight: 64, maxPixels: 4096
  }));
});
