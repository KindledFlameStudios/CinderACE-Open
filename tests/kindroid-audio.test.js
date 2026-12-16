// Kindroid FETCH_AUDIO credential policy tests.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..');

test('Kindroid FETCH_AUDIO omits credentials for arbitrary cross-origin URLs', async () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'kindroid-scraper.js'), 'utf8');
  assert.match(source, /fetch\(url,\s*\{\s*credentials:\s*'omit'\s*\}\)/);
  assert.doesNotMatch(source, /fetch\(url,\s*\{\s*credentials:\s*'include'\s*\}\)/);

  let listener;
  const requests = [];
  class TestFileReader {
    readAsDataURL(blob) {
      this.result = 'data:' + blob.type + ';base64,c2Vuc2l0aXZl';
      queueMicrotask(() => this.onloadend());
    }
  }
  const context = {
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } },
    window: { location: { href: 'https://kindroid.ai/chat/fixture', pathname: '/chat/fixture' } },
    document: { querySelectorAll() { return []; } },
    fetch(url, options) {
      requests.push({ url, options });
      return Promise.resolve({
        blob: () => Promise.resolve({ type: 'audio/mpeg', size: 12 })
      });
    },
    FileReader: TestFileReader,
    MutationObserver: class {},
    WheelEvent: class {},
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    Promise,
    queueMicrotask
  };
  vm.runInNewContext(source, context, { filename: 'kindroid-scraper.js' });
  assert.equal(typeof listener, 'function');

  const response = await new Promise((resolve) => {
    const handled = listener({
      command: 'FETCH_AUDIO',
      urls: ['https://arbitrary-audio.example/cross-origin.mp3']
    }, {}, resolve);
    assert.equal(handled, true);
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://arbitrary-audio.example/cross-origin.mp3');
  assert.equal(requests[0].options.credentials, 'omit');
  assert.notEqual(requests[0].options.credentials, 'include');
  assert.deepEqual(JSON.parse(JSON.stringify(response)), {
    audio: [{ index: 0, base64: 'data:audio/mpeg;base64,c2Vuc2l0aXZl', type: 'audio/mpeg', size: 12 }]
  });
});
