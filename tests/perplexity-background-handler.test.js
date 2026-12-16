'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const route = 'https://www.perplexity.ai/search/background-fixture';
const captureId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const markerAttribute = 'data-cinderace-scroll-guard';

test('background import and runtime listener route guard messages through the fixed broker', async () => {
  const imports = [];
  const calls = [];
  let messageListener;
  const event = () => ({ addListener(listener) { this.listener = listener; } });
  const runtimeOnMessage = { addListener(listener) { messageListener = listener; } };
  const chrome = {
    runtime: {
      id: 'fixture-extension',
      onMessage: runtimeOnMessage,
      onConnect: event(),
      lastError: null
    },
    storage: { local: {
      get(_keys, callback) { queueMicrotask(() => callback({ sidePanelMode: false })); },
      set: async () => {}
    } },
    sidePanel: {
      setPanelBehavior: async () => {}, close: async () => {}, open: async () => {}
    },
    action: { setPopup() {}, onClicked: event() },
    tabs: {
      onActivated: event(),
      onUpdated: event(),
      async get(id) { return { id, url: route }; }
    },
    scripting: { async executeScript(details) {
      calls.push(details);
      return [{ frameId: 0, documentId: 'fixture-document', result: {
        ok: true, status: 'armed', suppressedWrites: 3
      } }];
    } }
  };
  let context;
  const importScripts = (...names) => {
    imports.push(...names);
    for (const name of names) {
      vm.runInContext(fs.readFileSync(path.join(root, name), 'utf8'), context, { filename: name });
    }
  };
  context = vm.createContext({ chrome, importScripts, console, URL, queueMicrotask });
  vm.runInContext(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), context, { filename: 'background.js' });

  assert.deepEqual(imports, ['media-fetch.js', 'perplexity-scroll-guard.js', 'kindroid-audio-bridge.js']);
  assert.equal(typeof context.cinderACEPerplexityMainScrollGuard, 'function',
    'the MAIN function is present after the service-worker imports');
  assert.equal(typeof messageListener, 'function', 'the background runtime listener is registered');

  const response = await new Promise(resolve => {
    const keepChannelOpen = messageListener({
      command: 'CINDERACE_PERPLEXITY_SCROLL_GUARD', action: 'arm', captureId,
      markerAttribute, frozenHref: route, expiresAt: Date.now() + 10000,
      tabId: 999, code: 'alert(1)'
    }, {
      id: 'fixture-extension', tab: { id: 42 }, frameId: 0,
      documentId: 'fixture-document', url: route
    }, resolve);
    assert.equal(keepChannelOpen, true, 'the asynchronous response channel stays open');
  });

  assert.equal(calls.length, 1, 'the listener invokes the imported broker and its fixed executeScript function');
  assert.equal(calls[0].func, context.cinderACEPerplexityMainScrollGuard);
  assert.equal(calls[0].world, 'MAIN');
  assert.equal(JSON.stringify(calls[0].target), JSON.stringify({ tabId: 42, documentIds: ['fixture-document'] }),
    'the request cannot override native sender targeting');
  assert.equal(JSON.stringify(response), JSON.stringify({ success: true, status: 'armed', suppressedWrites: 3 }));
  assert.deepEqual(Object.keys(response).sort(), ['status', 'success', 'suppressedWrites']);
  assert.ok(response.status.length <= 40);
  assert.ok(Number.isSafeInteger(response.suppressedWrites) && response.suppressedWrites >= 0);
  await new Promise(resolve => setImmediate(resolve));
});
