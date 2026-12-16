// ACE-02 runtime tests: execute the CURRENT popup.js handleExport in the same
// vm bundle the browser loads (html-safe.js → export-core.js → popup.js) with
// an instrumented chrome stub. These tests exercise real behavior (messages
// sent, downloads produced, statuses shown) — they fail against the old
// re-querying, envelope-crashing, mutable-state implementation.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const { REPO_ROOT, loadClassicBundle, evalInContext } = require('./helpers/load-classic.js');

const URL_ORIGINAL = 'https://claude.ai/chat/abc123';
const URL_SWITCHED = 'https://claude.ai/chat/OTHER999';

// generateFilename derives the date from the live clock (UTC) — tests must
// not hardcode it.
const today = () => new Date().toISOString().split('T')[0];
// Let pending microtasks (tab query → sendMessage registration) settle.
const flush = () => new Promise((r) => setImmediate(r));

function extractPdfText(bytes) {
  const raw = Buffer.from(bytes).toString('latin1');
  const text = [];
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)) {
    try {
      const stream = zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1');
      for (const item of stream.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) {
        text.push(Buffer.from(item[1], 'hex').toString('latin1'));
      }
    } catch {}
  }
  return text.join('\n');
}

const OK_ENVELOPE = {
  success: true,
  data: {
    metadata: { title: 'My Thread', platform: 'claude', date: '2026-09-10' },
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' }
    ]
  }
};

class FakeZip {
  constructor() { this.files = {}; FakeZip.instances.push(this); }
  file(name, content) { this.files[name] = content; }
  async generateAsync() { return { __fakeZip: true, files: this.files }; }
}
FakeZip.instances = [];

function makeChromeStub({ activeTab, sendMessageHandler, executeScriptHandler }) {
  const state = {
    queryCalls: 0,
    messages: [],
    runtimeMessages: [],
    tabsCreated: [],
    downloads: [],
    injections: [],
    storageGets: [],
    storageSets: [],
    stored: {},
    activeTab: activeTab,
    tabsById: activeTab ? { [activeTab.id]: activeTab } : {}
  };
  const chrome = {
    runtime: {
      sendMessage(message) { state.runtimeMessages.push(message); return Promise.resolve({}); },
      onMessage: { addListener() {} },
      getURL(p) { return 'chrome-extension://test/' + p; }
    },
    storage: {
      local: {
        set(obj, cb) {
          state.storageSets.push(obj);
          Object.assign(state.stored, obj);
          if (cb) cb();
          return Promise.resolve();
        },
        get(keys, cb) {
          state.storageGets.push(keys);
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) { if (k in state.stored) out[k] = state.stored[k]; }
          if (cb) cb(out);
          return Promise.resolve(out);
        },
        remove() { return Promise.resolve(); }
      }
    },
    tabs: {
      query() {
        state.queryCalls++;
        return Promise.resolve([state.activeTab]);
      },
      get(tabId) {
        // Live read of a tab BY ID — what sourceStillBound uses. Independent
        // of which tab is "active". Tests simulate navigation by replacing
        // tabsById[id].
        const live = state.tabsById[tabId];
        if (live) return Promise.resolve(live);
        return Promise.reject(new Error('tab not found'));
      },
      sendMessage(tabId, msg, options) {
        state.messages.push({ tabId, msg, options });
        return sendMessageHandler(tabId, msg);
      },
      create(creation) { state.tabsCreated.push(creation); }
    },
    downloads: {
      download(options, callback) {
        state.downloads.push(options);
        if (callback) callback(state.downloads.length);
        return Promise.resolve(state.downloads.length);
      }
    }
  };
  if (executeScriptHandler) {
    chrome.scripting = {
      executeScript(details) {
        state.injections.push(details);
        return executeScriptHandler(details, state);
      }
    };
  }
  return { chrome, state };
}

// Load the runtime bundle with spies; optional extraSetup runs before the
// export so tests can preset settings/elements/stubs in the sandbox.
function makeBundle(chrome, extraSetup, lazyPdf = false) {
  const initialScripts = lazyPdf
    ? ['export-themes.js', 'media-fetch.js', 'html-safe.js', 'export-core.js', 'popup.js']
    : ['pdf-lib.min.js', 'export-themes.js', 'media-fetch.js', 'pdf-export.js', 'html-safe.js', 'export-core.js', 'popup.js'];
  const bundle = loadClassicBundle(initialScripts, { chrome, JSZip: FakeZip });
  if (lazyPdf) {
    bundle.sandbox.__loadExtensionScript = (url) => {
      const resource = String(url).replace(/^chrome-extension:\/\/test\//, '');
      bundle.sandbox.__loadedExtensionScripts.push(resource);
      const source = fs.readFileSync(path.join(REPO_ROOT, resource), 'utf8');
      vm.runInContext(source, bundle.context, { filename: resource });
    };
    evalInContext(bundle.context, `
      globalThis.__loadedExtensionScripts = [];
      document.head.appendChild = function (script) {
        globalThis.__extensionScriptLoad(script);
      };
    `);
    bundle.sandbox.__extensionScriptLoad = (script) => {
      try {
        bundle.sandbox.__loadExtensionScript(script.src);
        script.onload();
      } catch (error) {
        script.onerror();
      }
    };
  }
  evalInContext(bundle.context, `
    globalThis.__statuses = [];
    globalThis.__downloads = [];
    const __origShow = showStatus;
    showStatus = function (message, type) {
      globalThis.__statuses.push({ m: String(message), t: type || 'info' });
      return __origShow(message, type);
    };
    elements.statusMessage = { textContent: '', className: '' };
    downloadFile = function (content, filename) {
      globalThis.__downloads.push({ content: String(content), filename: String(filename) });
    };
    elements.includeImagesCheckbox = { checked: false };
    elements.includeAudioCheckbox = { checked: false };
    elements.diaryModeCheckbox = { checked: false };
    elements.notionPageSelect = null;
    elements.gdriveFolderSelect = null;
    elements.dropboxFolderSelect = null;
    // Node's native URL.createObjectURL validates Blob realm — replace with a
    // test double so the ZIP download path runs in the sandbox.
    URL.createObjectURL = function () { return 'blob:fake'; };
    URL.revokeObjectURL = function () {};
    exportInFlight = false;
    currentState.platform = 'claude';
    currentState.format = 'markdown';
    currentState.destination = 'download';
    currentState.user = 'User';
    currentState.ai = 'Assistant';
    currentState.threadName = '';
    currentState.exportTheme = 'default';
    currentState.tabUrl = '${URL_ORIGINAL}';
    globalThis.__T = { handleExport: handleExport, isInFlight: function () { return exportInFlight; } };
  `);
  if (extraSetup) {
    evalInContext(bundle.context, extraSetup);
  }
  return {
    T: bundle.sandbox.__T,
    context: bundle.context,
    sandbox: bundle.sandbox,
    statuses: () => evalInContext(bundle.context, 'globalThis.__statuses'),
    downloads: () => evalInContext(bundle.context, 'globalThis.__downloads'),
    notionCalls: () => evalInContext(bundle.context, 'globalThis.__notionCalls')
  };
}

function defaultHandler(responseForExtract) {
  return (tabId, msg) => {
    if (msg.command === 'EXTRACT_CONVERSATION') return Promise.resolve(responseForExtract);
    if (msg.command === 'FETCH_IMAGES') return Promise.resolve({ images: [] });
    return Promise.resolve({});
  };
}

for (const format of ['markdown', 'txt', 'html', 'json', 'jsonl', 'jsonl-clean']) {
  test(format + ' exports without entitlement, even with a legacy pending account', async () => {
    const { chrome, state } = makeChromeStub({
      activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
      sendMessageHandler: defaultHandler(OK_ENVELOPE)
    });
    state.stored.kfs_session = { proofRequired: true };
    const bundle = makeBundle(chrome, "currentState.format = '" + format + "';");
    await bundle.T.handleExport();
    assert.equal(bundle.downloads().length, 1, JSON.stringify(bundle.statuses()));
    assert.equal(state.runtimeMessages.some(m => /PAID|PAYMENT|LICENSE/.test(m.command)), false);
  });
}

const PERPLEXITY_URL = 'https://www.perplexity.ai/search/opaque-conversation-key';
const PERPLEXITY_READY = {
  success: true,
  reader: 'cinderace-perplexity',
  protocol: 1,
  origin: 'https://www.perplexity.ai',
  href: PERPLEXITY_URL,
  isTopFrame: true
};
const PERPLEXITY_DOCUMENT_ID = 'perplexity-document-1';

function makePerplexityBundle({ sendMessageHandler, executeScriptHandler }) {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: PERPLEXITY_URL, title: 'Search' },
    sendMessageHandler,
    executeScriptHandler
  });
  const bundle = makeBundle(chrome, `
    currentState.platform = 'perplexity';
    currentState.tabUrl = '${PERPLEXITY_URL}';
  `);
  return { ...bundle, chrome, state };
}

function perplexityProbeResult(url = PERPLEXITY_URL) {
  return [{
    frameId: 0,
    documentId: PERPLEXITY_DOCUMENT_ID,
    result: { origin: 'https://www.perplexity.ai', href: url, isTopFrame: true }
  }];
}

test('Perplexity runtime: missing reader bootstraps packaged scripts, handshakes, extracts once, and downloads', async () => {
  let handshakes = 0;
  const bundle = makePerplexityBundle({
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'CINDERACE_PERPLEXITY_READY') {
        handshakes++;
        if (handshakes === 1) return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
        return Promise.resolve(PERPLEXITY_READY);
      }
      if (msg.command === 'EXTRACT_CONVERSATION') return Promise.resolve(OK_ENVELOPE);
      return Promise.resolve({});
    },
    executeScriptHandler: (details) => details.func
      ? Promise.resolve(perplexityProbeResult())
      : Promise.resolve([{ frameId: 0, documentId: PERPLEXITY_DOCUMENT_ID }])
  });

  await bundle.T.handleExport();

  assert.deepEqual(JSON.parse(JSON.stringify(bundle.state.injections[0].target)), { tabId: 5, frameIds: [0] });
  assert.deepEqual(JSON.parse(JSON.stringify(bundle.state.injections[1].target)), { tabId: 5, documentIds: [PERPLEXITY_DOCUMENT_ID] });
  assert.deepEqual(JSON.parse(JSON.stringify(bundle.state.injections[1].files)), ['media-fetch.js', 'perplexity-scraper.js']);
  assert.deepEqual(bundle.state.messages.map((entry) => entry.msg.command), [
    'CINDERACE_PERPLEXITY_READY',
    'CINDERACE_PERPLEXITY_READY',
    'EXTRACT_CONVERSATION'
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(bundle.state.messages.map((entry) => entry.options))), [
    { frameId: 0 },
    { documentId: PERPLEXITY_DOCUMENT_ID },
    { documentId: PERPLEXITY_DOCUMENT_ID }
  ]);
  assert.equal(bundle.state.messages.filter((entry) => entry.msg.command === 'EXTRACT_CONVERSATION').length, 1);
  assert.equal(bundle.downloads().length, 1);
  assert.match(bundle.statuses().at(-1).m, /Conversation downloaded!/);
});

test('Perplexity runtime: source navigation before or during probe prevents script injection and extraction', async (t) => {
  await t.test('navigation before bootstrap starts', async () => {
    let bundle;
    bundle = makePerplexityBundle({
      sendMessageHandler: () => {
        bundle.state.tabsById[5] = { id: 5, url: 'https://chatgpt.com/c/other', title: 'Other AI' };
        return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
      },
      executeScriptHandler: () => Promise.resolve(perplexityProbeResult())
    });

    await bundle.T.handleExport();

    assert.equal(bundle.state.injections.length, 0);
    assert.equal(bundle.state.messages.filter((entry) => entry.msg.command === 'EXTRACT_CONVERSATION').length, 0);
    assert.match(bundle.statuses().at(-1).m, /source page changed/i);
  });

  await t.test('navigation while the origin probe is pending', async () => {
    let resolveProbe;
    const bundle = makePerplexityBundle({
      sendMessageHandler: () => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')),
      executeScriptHandler: () => new Promise((resolve) => { resolveProbe = resolve; })
    });
    const run = bundle.T.handleExport();
    await flush();
    assert.equal(bundle.state.injections.length, 1, 'the pending call is only the read-only origin probe');
    bundle.state.tabsById[5] = { id: 5, url: 'https://chatgpt.com/c/other', title: 'Other AI' };
    resolveProbe(perplexityProbeResult());
    await run;

    assert.equal(bundle.state.injections.length, 1, 'local scraper files must not be injected after source drift');
    assert.equal(bundle.state.messages.filter((entry) => entry.msg.command === 'EXTRACT_CONVERSATION').length, 0);
    assert.match(bundle.statuses().at(-1).m, /source page changed/i);
  });

  await t.test('probe sees a different Perplexity conversation even while tab metadata is stale', async () => {
    const bundle = makePerplexityBundle({
      sendMessageHandler: () => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')),
      executeScriptHandler: (details) => details.func
        ? Promise.resolve(perplexityProbeResult('https://www.perplexity.ai/search/different-conversation'))
        : Promise.resolve([])
    });
    await bundle.T.handleExport();

    assert.equal(bundle.state.injections.length, 1, 'only the guarded origin/URL probe may run');
    assert.equal(bundle.state.messages.filter((entry) => entry.msg.command === 'EXTRACT_CONVERSATION').length, 0);
    assert.match(bundle.statuses().at(-1).m, /page changed before CinderACE could restore/i);
  });
});

test('Perplexity runtime: ready reader is checked against the frozen source before extraction dispatch', async () => {
  let resolveReady;
  const bundle = makePerplexityBundle({
    sendMessageHandler: (_tabId, msg) => msg.command === 'CINDERACE_PERPLEXITY_READY'
      ? new Promise((resolve) => { resolveReady = resolve; })
      : Promise.resolve(OK_ENVELOPE)
  });
  const run = bundle.T.handleExport();
  await flush();
  bundle.state.tabsById[5] = { id: 5, url: 'https://www.perplexity.ai/search/another-conversation', title: 'Other' };
  resolveReady(PERPLEXITY_READY);
  await run;

  assert.equal(bundle.state.injections.length, 0);
  assert.deepEqual(bundle.state.messages.map((entry) => entry.msg.command), ['CINDERACE_PERPLEXITY_READY']);
  assert.equal(bundle.downloads().length, 0);
  assert.match(bundle.statuses().at(-1).m, /source page changed/i);
});

test('Perplexity runtime: static reader needs no receiver document ID and extraction is never retried', async (t) => {
  await t.test('normal static reader uses the top frame', async () => {
    const bundle = makePerplexityBundle({
      sendMessageHandler: (_tabId, msg) => msg.command === 'CINDERACE_PERPLEXITY_READY'
        ? Promise.resolve(PERPLEXITY_READY)
        : Promise.resolve(OK_ENVELOPE)
    });
    await bundle.T.handleExport();

    assert.deepEqual(bundle.state.messages.map((entry) => entry.msg.command), [
      'CINDERACE_PERPLEXITY_READY', 'EXTRACT_CONVERSATION'
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(bundle.state.messages.map((entry) => entry.options))), [
      { frameId: 0 }, { frameId: 0 }
    ]);
    assert.equal(bundle.downloads().length, 1);
  });

  await t.test('failed extraction is sent once and does not trigger bootstrap', async () => {
    const bundle = makePerplexityBundle({
      sendMessageHandler: (_tabId, msg) => msg.command === 'CINDERACE_PERPLEXITY_READY'
        ? Promise.resolve(PERPLEXITY_READY)
        : Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')),
      executeScriptHandler: () => Promise.resolve(perplexityProbeResult())
    });
    await bundle.T.handleExport();

    assert.equal(bundle.state.injections.length, 0);
    assert.equal(bundle.state.messages.filter((entry) => entry.msg.command === 'EXTRACT_CONVERSATION').length, 1);
  });
});

test('Perplexity runtime: missing or denied scripting access gives actionable, ID-free status', async (t) => {
  await t.test('scripting API unavailable', async () => {
    const bundle = makePerplexityBundle({
      sendMessageHandler: () => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'))
    });
    await bundle.T.handleExport();

    assert.match(bundle.statuses().at(-1).m, /cannot restore Perplexity support automatically/i);
    assert.match(bundle.statuses().at(-1).m, /site access to www\.perplexity\.ai/i);
    assert.equal(bundle.state.messages.filter((entry) => entry.msg.command === 'EXTRACT_CONVERSATION').length, 0);
  });

  await t.test('browser denies the origin probe', async () => {
    const bundle = makePerplexityBundle({
      sendMessageHandler: () => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')),
      executeScriptHandler: () => Promise.reject(new Error(
        `Cannot access contents of url https://www.perplexity.ai/search/${'private-thread-key'}. Extension manifest must request permission.`
      ))
    });
    await bundle.T.handleExport();

    const status = bundle.statuses().at(-1).m;
    assert.match(status, /Check that CinderACE has site access/i);
    assert.match(status, /Browser reason: Cannot access contents of url https:\/\/www\.perplexity\.ai/i);
    assert.doesNotMatch(status, /private-thread-key/);
    assert.equal(bundle.state.injections.length, 1);
    assert.equal(bundle.state.messages.filter((entry) => entry.msg.command === 'EXTRACT_CONVERSATION').length, 0);
  });
});

test('Perplexity runtime: ExtensionsSettings denial gets policy guidance without reload advice or URL leakage', async (t) => {
  const observedPolicyError = new Error(
    'This page cannot be scripted due to an ExtensionsSettings policy. URL: https://www.perplexity.ai/search/private-thread-key'
  );

  for (const deniedStage of ['probe', 'injection']) {
    await t.test(`${deniedStage} denial`, async () => {
      const bundle = makePerplexityBundle({
        sendMessageHandler: () => Promise.reject(new Error(
          'Could not establish connection. Receiving end does not exist.'
        )),
        executeScriptHandler: (details) => {
          if (details.func && deniedStage === 'probe') return Promise.reject(observedPolicyError);
          if (details.func) return Promise.resolve(perplexityProbeResult());
          return Promise.reject(observedPolicyError);
        }
      });
      await bundle.T.handleExport();

      const status = bundle.statuses().at(-1).m;
      assert.match(status, /ExtensionsSettings policy/i);
      assert.match(status, /opening the same conversation in Chrome or Edge with CinderACE installed/i);
      assert.match(status, /Browser reason: This page cannot be scripted due to an ExtensionsSettings policy/i);
      assert.doesNotMatch(status, /site access|reload/i);
      assert.doesNotMatch(status, /private-thread-key/);
      assert.equal(bundle.state.messages.filter((entry) => entry.msg.command === 'EXTRACT_CONVERSATION').length, 0);
      assert.equal(bundle.downloads().length, 0);
      assert.equal(bundle.state.injections.length, deniedStage === 'probe' ? 1 : 2);
    });
  }
});

test('Perplexity runtime: unrelated handshake rejection does not trigger injection or extraction retry', async () => {
  const bundle = makePerplexityBundle({
    sendMessageHandler: () => Promise.reject(new Error('The message port closed before a response was received.')),
    executeScriptHandler: () => Promise.resolve(perplexityProbeResult())
  });
  await bundle.T.handleExport();

  assert.equal(bundle.state.injections.length, 0);
  assert.equal(bundle.state.messages.length, 1);
  assert.match(bundle.statuses().at(-1).m, /message port closed/i);
});

test('Perplexity scraper: reinjection stays idempotent and readiness/extraction still work', async () => {
  const listeners = [];
  const onMessage = {
    addListener(listener) { listeners.push(listener); },
    hasListener(listener) { return listeners.includes(listener); }
  };
  const userMessage = { textContent: 'a test query' };
  const thread = {
    querySelectorAll(selector) {
      if (selector === '[class*="whitespace-pre-line"]') return [userMessage];
      return [];
    }
  };
  const { loadClassicScript, evalInContext } = require('./helpers/load-classic.js');
  const scraper = loadClassicScript('perplexity-scraper.js', {
    location: { href: PERPLEXITY_URL, origin: 'https://www.perplexity.ai' },
    document: { querySelector() { return thread; } },
    chrome: { runtime: { onMessage } }
  });
  evalInContext(scraper.context, 'window.top = window;');
  const source = require('node:fs').readFileSync(
    require('node:path').join(require('./helpers/load-classic.js').REPO_ROOT, 'perplexity-scraper.js'),
    'utf8'
  );

  evalInContext(scraper.context, source);
  assert.equal(listeners.length, 1, 'second injection must not register a duplicate message listener');

  listeners.splice(0, listeners.length); // simulate the runtime clearing listeners while the world sentinel remains
  evalInContext(scraper.context, source);
  assert.equal(listeners.length, 1, 'retained sentinel must re-register when the current runtime has lost its listener');
  evalInContext(scraper.context, source);
  assert.equal(listeners.length, 1, 'the restored listener must remain idempotent');

  let readyResponse;
  const keepReadyChannel = listeners[0](
    { command: 'CINDERACE_PERPLEXITY_READY' },
    { documentId: 'popup-document-id-is-not-the-reader-document' },
    (response) => { readyResponse = response; }
  );
  assert.equal(keepReadyChannel, false);
  assert.deepEqual(JSON.parse(JSON.stringify(readyResponse)), PERPLEXITY_READY);

  let extractionResponse;
  const keepExtractChannel = listeners[0](
    { command: 'EXTRACT_CONVERSATION' },
    { documentId: 'popup-document-id-is-not-the-reader-document' },
    (response) => { extractionResponse = response; }
  );
  assert.equal(keepExtractChannel, true);
  await flush();
  const extracted = JSON.parse(JSON.stringify(extractionResponse));
  assert.equal(extracted.success, true);
  assert.deepEqual(extracted.data.messages, [{ role: 'user', content: 'a test query' }]);
});

// ---------------------------------------------------------------------------
// RUNTIME-03: duplicate-click guard
// ---------------------------------------------------------------------------

test('duplicate click while export in flight: no second extraction request, honest status, guard released', async () => {
  let resolveExtract;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') {
        return new Promise((res) => { resolveExtract = res; });
      }
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome);
  const T = bundle.T;

  const first = T.handleExport();
  const second = T.handleExport(); // arrives while the first is awaiting extraction
  await second;

  assert.equal(state.messages.length, 1, 'a second click must NOT send another extraction request');
  const noopStatus = bundle.statuses().at(-1);
  assert.match(noopStatus.m, /already in progress/i);

  resolveExtract(OK_ENVELOPE);
  await first;

  assert.equal(T.isInFlight(), false, 'guard must be released in finally');
  const finalStatus = bundle.statuses().at(-1);
  assert.match(finalStatus.m, /Conversation downloaded!/);
  assert.equal(bundle.downloads().length, 1);
});

test('guard is released on early-return error paths too', async () => {
  const { chrome } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: defaultHandler({ success: false, error: 'boom' })
  });
  const bundle = makeBundle(chrome);
  await bundle.T.handleExport();
  assert.equal(bundle.T.isInFlight(), false, 'finally must release the guard on error early-returns');
});

// ---------------------------------------------------------------------------
// RUNTIME-01 / ARCH-14: envelope handling at the runtime level
// ---------------------------------------------------------------------------

test('runtime: nested {data:{error}} shows "Export failed: <reason>" and downloads nothing', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: defaultHandler({ success: true, data: { error: 'selector exploded' } })
  });
  const bundle = makeBundle(chrome);
  await bundle.T.handleExport();
  const s = bundle.statuses().at(-1);
  assert.match(s.m, /Export failed: selector exploded/);
  assert.equal(s.t, 'error');
  assert.equal(bundle.downloads().length, 0);
  assert.equal(state.messages.length, 1);
});

test('runtime: messages:[] is rejected as no usable conversation — no archive, no success', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: defaultHandler({ success: true, data: { metadata: { title: 'x' }, messages: [] } })
  });
  const bundle = makeBundle(chrome);
  await bundle.T.handleExport();
  const s = bundle.statuses().at(-1);
  assert.match(s.m, /no usable conversation/i);
  assert.equal(s.t, 'error');
  assert.equal(bundle.downloads().length, 0);
  assert.equal(state.messages.length, 1, 'extraction itself was attempted exactly once');
});

test('runtime: flat legacy envelope {metadata,messages} still exports successfully', async () => {
  const { chrome } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: defaultHandler({
      metadata: { title: 'Flat Thread', platform: 'claude' },
      messages: [{ role: 'user', content: 'flat shape' }]
    })
  });
  const bundle = makeBundle(chrome);
  await bundle.T.handleExport();
  const d = bundle.downloads().at(-1);
  assert.match(d.filename, new RegExp(`^Flat_Thread_${today()}\\.md$`));
  assert.match(d.content, /flat shape/);
  assert.match(bundle.statuses().at(-1).m, /Conversation downloaded!/);
});

test('runtime: partial capture with warnings preserves messages and says so in the receipt', async () => {
  const { chrome } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: defaultHandler({
      success: true,
      data: {
        metadata: { title: 'My Thread', platform: 'claude' },
        messages: [{ role: 'user', content: 'captured before cutoff' }],
        warnings: ['virtualized viewport cut off 12 messages']
      }
    })
  });
  const bundle = makeBundle(chrome);
  await bundle.T.handleExport();
  const d = bundle.downloads();
  assert.equal(d.length, 1, 'captured messages must NOT be thrown away');
  assert.match(d[0].content, /captured before cutoff/);
  const s = bundle.statuses().at(-1);
  assert.match(s.m, /partial capture: virtualized viewport cut off 12 messages/);
  assert.equal(s.t, 'info', 'partial capture must not be reported as a clean success');
});

// ---------------------------------------------------------------------------
// RUNTIME-02: frozen settings — later stages read the snapshot
// ---------------------------------------------------------------------------

test('runtime: mid-flight state mutations cannot change format, names, or destination', async () => {
  let resolveExtract;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return new Promise((res) => { resolveExtract = res; });
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome);
  const T = bundle.T;
  const run = T.handleExport();
  await flush(); // let the extraction request actually go out
  resolveExtract(OK_ENVELOPE);
  // Mutate EVERYTHING the export decided from before the remaining stages run.
  evalInContext(bundle.context, `
    currentState.format = 'txt';
    currentState.user = 'Hacked';
    currentState.ai = 'HackedAI';
    currentState.destination = 'notion';
    currentState.threadName = 'MUTATED';
  `);
  await run;

  // The request itself carried the frozen format/names.
  assert.equal(state.messages[0].msg.format, 'markdown');
  assert.equal(state.messages[0].msg.names.user, 'User');
  assert.equal(state.messages[0].msg.names.ai, 'Assistant');
  // Delivery stayed on the frozen download path (destination snapshot).
  assert.equal(bundle.downloads().length, 1, 'destination must not be redirected mid-flight');
  const d = bundle.downloads()[0];
  assert.match(d.filename, new RegExp(`^My_Thread_${today()}\\.md$`), 'filename must come from the frozen format/thread name');
  assert.ok(!d.content.includes('Hacked'), 'formatter names must come from the frozen snapshot');
  const s = bundle.statuses().at(-1);
  assert.match(s.m, /Conversation downloaded!/);
});

test('runtime: PDF direct generation downloads real bytes from the frozen snapshot', async () => {
  let resolveExtract;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return new Promise((res) => { resolveExtract = res; });
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome, `
    currentState.format = 'pdf';
    currentState.threadName = 'Frozen Thread';
    elements.diaryModeCheckbox = { checked: true };
  `, true);
  const run = bundle.T.handleExport();
  await flush();
  resolveExtract({
    success: true,
    data: {
      metadata: { title: 'Diary', contentType: 'diary' },
      messages: [{ role: 'user', content: 'dear diary' }]
    }
  });
  evalInContext(bundle.context, `currentState.threadName = 'MUTATED';`);
  await run;

  assert.equal(state.tabsCreated.length, 0, 'direct PDF must not open a preview tab');
  assert.equal(state.downloads.length, 1, 'direct PDF must dispatch one browser download');
  const download = state.downloads[0];
  assert.match(download.filename, /\.pdf$/, 'download filename must end in .pdf');
  assert.match(download.url, /^blob:/, 'download must use a Blob/object URL');
  assert.equal(state.storageGets.length, 0, 'direct PDF must not read preview storage');
  assert.equal(Object.keys(state.stored).length, 0, 'direct PDF must not write preview storage');
  assert.match(bundle.statuses().at(-1).m, /PDF download started/);
  const loaded = evalInContext(bundle.context, 'globalThis.__loadedExtensionScripts');
  assert.ok(loaded.indexOf('pdf-lib.min.js') < loaded.indexOf('pdf-export.js'));
  assert.ok(loaded.indexOf('fontkit.min.js') < loaded.indexOf('pdf-export.js'));
});

test('runtime: navigation during lazy PDF loading stops before source extraction', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: () => Promise.resolve(OK_ENVELOPE)
  });
  const bundle = makeBundle(chrome, `
    currentState.format = 'pdf';
  `, true);
  const pendingLoads = [];
  bundle.sandbox.__extensionScriptLoad = (script) => {
    pendingLoads.push(() => {
      bundle.sandbox.__loadExtensionScript(script.src);
      script.onload();
    });
  };

  const run = bundle.T.handleExport();
  await flush();
  assert.equal(pendingLoads.length, 2, 'PDF libraries are pending before extraction dispatch');
  state.tabsById[5] = { id: 5, url: URL_SWITCHED, title: 'Other' };
  pendingLoads.slice(0, 2).forEach((finishLoad) => finishLoad());
  await flush();
  assert.equal(pendingLoads.length, 3, 'the generator loads after both libraries finish');
  pendingLoads[2]();
  await run;

  assert.equal(state.messages.length, 0, 'no extraction reaches the navigated page');
  assert.equal(state.downloads.length, 0);
  assert.match(bundle.statuses().at(-1).m, /source page changed while preparing export support/i);
});

// ---------------------------------------------------------------------------
// RUNTIME-02: image fetch stays bound to the original tab (no re-query)
// ---------------------------------------------------------------------------

test('runtime: image fetch uses the ORIGINAL frozen tab even after the active tab changes', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return Promise.resolve({
        success: true,
        data: {
          metadata: { title: 'My Thread', platform: 'claude' },
          messages: [{ role: 'user', content: 'pic', images: [{ type: 'uploaded', url: 'https://cdn.example/a.png' }] }]
        }
      });
      if (msg.command === 'FETCH_IMAGES') return Promise.resolve({ images: [] });
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome, `elements.includeImagesCheckbox = { checked: true };`);
  const run = bundle.T.handleExport();
  // Simulate the user switching the active tab BEFORE the image stage — the
  // old implementation re-queried the active tab here and would have fetched
  // from tab 99.
  state.activeTab = { id: 99, windowId: 1, url: URL_SWITCHED, title: 'Other' };
  await run;

  assert.equal(state.queryCalls, 1, 'the active tab must NEVER be re-queried for images');
  const commands = state.messages.map((m) => ({ tabId: m.tabId, command: m.msg.command }));
  assert.deepEqual(commands, [
    { tabId: 5, command: 'EXTRACT_CONVERSATION' },
    { tabId: 5, command: 'FETCH_IMAGES' }
  ], 'FETCH_IMAGES must be sent to the frozen original tab id');
  assert.match(bundle.statuses().at(-1).m, /Conversation downloaded!/);
});

// ---------------------------------------------------------------------------
// RUNTIME-04: navigation/source change detection
// ---------------------------------------------------------------------------

test('runtime: navigation on the download path skips media and saves captured data with an explicit partial warning', async () => {
  let resolveExtract;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return new Promise((res) => { resolveExtract = res; });
      if (msg.command === 'FETCH_IMAGES') return Promise.resolve({ images: [] });
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome, `elements.includeImagesCheckbox = { checked: true };`);
  const run = bundle.T.handleExport();
  await flush();
  // The page navigates to a different conversation while extraction is awaited.
  state.tabsById[5] = { id: 5, url: URL_SWITCHED, title: 'Other' };
  resolveExtract({
    success: true,
    data: {
      metadata: { title: 'My Thread', platform: 'claude' },
      messages: [{ role: 'user', content: 'captured', images: [{ type: 'uploaded', url: 'https://cdn.example/a.png' }] }]
    }
  });
  await run;

  const commands = state.messages.map((m) => m.msg.command);
  assert.ok(!commands.includes('FETCH_IMAGES'), 'no media may be fetched from a page that is no longer the source');
  const d = bundle.downloads();
  assert.equal(d.length, 1, 'already-captured non-empty data must be preserved via the local partial path');
  assert.match(d[0].content, /captured/);
  const s = bundle.statuses().at(-1);
  assert.match(s.m, /Source changed during export/);
  assert.match(s.m, /WITHOUT media/);
  assert.equal(s.t, 'error', 'a drift-preserved export must not read as a clean success');
});

test('runtime: source-drift standard Markdown and HTML keep occurrence-local media skip receipts', async () => {
  for (const format of ['markdown', 'html']) {
    let resolveExtract;
    const { chrome, state } = makeChromeStub({
      activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
      sendMessageHandler: (tabId, msg) => {
        if (msg.command === 'EXTRACT_CONVERSATION') return new Promise((resolve) => { resolveExtract = resolve; });
        if (msg.command === 'FETCH_IMAGES') return Promise.resolve({ images: [] });
        return Promise.resolve({});
      }
    });
    const bundle = makeBundle(chrome, `currentState.format = '${format}'; elements.includeImagesCheckbox = { checked: true };`);
    const run = bundle.T.handleExport();
    await flush();
    state.tabsById[5] = { id: 5, url: URL_SWITCHED, title: 'Other' };
    resolveExtract({
      success: true,
      data: {
        metadata: { title: 'Drifted media', platform: 'claude' },
        messages: [{ role: 'assistant', content: 'captured', images: [{
          type: 'generated', url: 'https://cdn.example/nonexistent.png'
        }] }]
      }
    });
    await run;

    const d = bundle.downloads();
    assert.equal(d.length, 1, `${format} must still save captured local data`);
    assert.match(d[0].content, /source page changed during export; media fetch was not attempted/);
    assert.doesNotMatch(d[0].content, /images\/image_001\.(?:png|jpg)/,
      `${format} must not emit a guessed companion filename`);
    assert.doesNotMatch(d[0].content, /https:\/\/cdn\.example\/nonexistent\.png/,
      `${format} must not emit the unavailable source URL as an image link`);
    if (format === 'html') assert.doesNotMatch(d[0].content, /<img\b/i);
  }
});

test('runtime: navigation on a cloud path stops honestly — nothing is delivered', async () => {
  let resolveExtract;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return new Promise((res) => { resolveExtract = res; });
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome, `
    globalThis.__notionCalls = [];
    currentState.destination = 'notion';
    elements.notionPageSelect = { value: 'page-1', selectedOptions: [{ textContent: 'My Page' }] };
    globalThis.NotionAuth = {
      getConnection: function () { return Promise.resolve({ accessToken: 'tok' }); },
      setLastPage: function () { globalThis.__notionCalls.push('setLastPage'); return Promise.resolve(); }
    };
    globalThis.NotionExport = {
      createPage: function () { globalThis.__notionCalls.push('createPage'); return Promise.resolve({ url: 'https://notion.test/page' }); }
    };
  `);
  const run = bundle.T.handleExport();
  await flush();
  // The page navigates to a different conversation during the await.
  state.tabsById[5] = { id: 5, url: URL_SWITCHED, title: 'Other' };
  resolveExtract(OK_ENVELOPE);
  await run;

  const s = bundle.statuses().at(-1);
  assert.match(s.m, /source page changed during export/i);
  assert.match(s.m, /Nothing was delivered/);
  assert.equal(s.t, 'error');
  assert.equal(bundle.notionCalls().length, 0, 'no cloud write may happen after the source changed');
  assert.equal(bundle.downloads().length, 0);
  assert.equal(state.messages.length, 1);
});

test('runtime: bulk export with drift preserves captured messages in a media-free ZIP', async () => {
  FakeZip.instances.length = 0;
  let resolveExtract;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return new Promise((res) => { resolveExtract = res; });
      if (msg.command === 'FETCH_IMAGES') return Promise.resolve({ images: [] });
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome, `
    currentState.format = 'bulk';
    elements.includeImagesCheckbox = { checked: true };
  `, true);
  const run = bundle.T.handleExport();
  await flush();
  // Navigation while extraction is awaited.
  state.tabsById[5] = { id: 5, url: URL_SWITCHED, title: 'Other' };
  resolveExtract({
    success: true,
    data: {
      metadata: { title: 'My Thread', platform: 'claude' },
      messages: [
        { role: 'user', content: 'bulk captured', images: [{
          type: 'generated', url: 'https://cdn.example/bulk-nonexistent.png'
        }] },
        { role: 'assistant', content: 'ok' }
      ]
    }
  });
  await run;

  assert.equal(state.messages.length, 1, 'no FETCH_IMAGES after drift');
  assert.equal(FakeZip.instances.length, 1, 'bulk ZIP is still produced from captured data');
  const names = Object.keys(FakeZip.instances[0].files);
  assert.ok(names.includes(`My_Thread_${today()}.md`), 'captured markdown must be in the ZIP');
  const formatNames = names.filter((name) => !name.startsWith('images/') && !name.startsWith('audio/'));
  assert.equal(formatNames.length, 7, 'bulk count must include the generated PDF and derive from actual entries');
  const pdfEntry = FakeZip.instances[0].files[`${'My_Thread'}_${today()}.pdf`];
  assert.ok(pdfEntry, 'bulk ZIP must contain a real PDF entry');
  const pdfBytes = pdfEntry && typeof pdfEntry.byteLength === 'number'
    ? new Uint8Array(pdfEntry)
    : new Uint8Array(await pdfEntry.arrayBuffer());
  assert.equal(Buffer.from(pdfBytes).subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(!names.some((n) => n.startsWith('images/')), 'ZIP must be media-free after drift');
  const markdown = String(FakeZip.instances[0].files[`${'My_Thread'}_${today()}.md`]);
  const html = String(FakeZip.instances[0].files[`${'My_Thread'}_${today()}.html`]);
  assert.match(markdown, /source page changed during export; media fetch was not attempted/);
  assert.match(html, /source page changed during export; media fetch was not attempted/);
  assert.doesNotMatch(markdown, /images\/image_001\.(?:png|jpg)/);
  assert.doesNotMatch(html, /<img\b/i);
  const pdfText = extractPdfText(pdfBytes);
  assert.match(pdfText, /Skipped: Message image 1: fetch error \(source page changed during export; media fetch was not attempted\)/,
    'Bulk PDF must retain the same occurrence-local skip receipt');
  const s = bundle.statuses().at(-1);
  assert.match(s.m, /Source changed during export/);
  assert.equal(s.t, 'error');
});
