// ACE-05 direct-PDF integration tests.
// These tests exercise current production runtime code and the vendored
// pdf-lib generator; the retired print-preview behavior has no test surface.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const PDFLib = require('../pdf-lib.min.js');
const RealJSZip = require('../jszip.min.js');
const { loadClassicBundle, evalInContext, REPO_ROOT } = require('./helpers/load-classic.js');
const core = require('../export-core.js');

const URL_ORIGINAL = 'https://claude.ai/chat/direct-pdf';
const TEST_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const OK_ENVELOPE = {
  success: true,
  data: {
    metadata: { title: 'Direct Thread', platform: 'claude', date: '2026-09-12' },
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' }
    ]
  }
};

function directPdfText(bytes) {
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

function makeChromeStub({ activeTab, sendMessageHandler, downloadBehavior, withOnChanged = false }) {
  const behavior = downloadBehavior || {};
  const state = {
    queryCalls: 0, messages: [], tabsCreated: [], downloads: [],
    stored: {}, storageGets: [], storageSets: [], activeTab,
    changedListeners: [], removedListeners: [],
    tabsById: activeTab ? { [activeTab.id]: activeTab } : {}
  };
  const chrome = {
    runtime: {
      sendMessage() { return Promise.resolve({}); },
      onMessage: { addListener() {} },
      getURL(p) { return 'chrome-extension://test/' + p; },
      lastError: null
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
          for (const key of list) if (key in state.stored) out[key] = state.stored[key];
          if (cb) cb(out);
          return Promise.resolve(out);
        },
        remove(keys, cb) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) delete state.stored[key];
          if (cb) cb();
          return Promise.resolve();
        }
      }
    },
    tabs: {
      query() { state.queryCalls++; return Promise.resolve([state.activeTab]); },
      get(tabId) {
        const live = state.tabsById[tabId];
        return live ? Promise.resolve(live) : Promise.reject(new Error('tab not found'));
      },
      sendMessage(tabId, msg) {
        state.messages.push({ tabId, msg });
        return sendMessageHandler(tabId, msg);
      },
      create(details) { state.tabsCreated.push(details); }
    },
    downloads: {
      ...(withOnChanged ? {
        onChanged: {
          addListener(listener) { state.changedListeners.push(listener); },
          removeListener(listener) { state.removedListeners.push(listener); }
        }
      } : {}),
      download(details, callback) {
        state.downloads.push(details);
        if (behavior.throw) throw new Error(behavior.throw);
        if (behavior.callbackError) {
          chrome.runtime.lastError = { message: behavior.callbackError };
          if (callback) callback(undefined);
          chrome.runtime.lastError = null;
          return undefined;
        }
        if (callback) callback(state.downloads.length);
        return Promise.resolve(state.downloads.length);
      }
    }
  };
  return { chrome, state };
}

function makeBundle(chrome, setup, zipLib) {
  const runtimeZip = zipLib || class { file() {} async generateAsync() { return new Blob(); } };
  const paths = zipLib === RealJSZip
    ? ['jszip.min.js', 'pdf-lib.min.js', 'fontkit.min.js', 'export-themes.js', 'media-fetch.js', 'pdf-export.js', 'html-safe.js', 'export-core.js', 'popup.js']
    : ['pdf-lib.min.js', 'fontkit.min.js', 'export-themes.js', 'media-fetch.js', 'pdf-export.js', 'html-safe.js', 'export-core.js', 'popup.js'];
  const globals = { chrome, PDFLib, Blob, btoa, AbortController };
  globals.fetch = async (url) => {
    const prefix = 'chrome-extension://test/';
    if (typeof url !== 'string' || !url.startsWith(prefix + 'fonts/')) {
      throw new Error('unexpected runtime fetch: ' + String(url));
    }
    const bytes = fs.readFileSync(path.join(REPO_ROOT, url.slice(prefix.length)));
    return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  };
  if (zipLib !== RealJSZip) globals.JSZip = runtimeZip;
  if (zipLib === RealJSZip) {
    // The shared loader uses no-op timers for synchronous tests. Real JSZip's
    // worker needs actual scheduling for this one end-to-end round-trip.
    globals.setTimeout = setTimeout;
    globals.clearTimeout = clearTimeout;
  }
  const bundle = loadClassicBundle(paths, globals);
  evalInContext(bundle.context,
    'globalThis.__statuses = [];\n' +
    'const __showStatus = showStatus;\n' +
    'showStatus = function (message, type) {\n' +
    '  globalThis.__statuses.push({ message: String(message), type: type || "info" });\n' +
    '  return __showStatus(message, type);\n' +
    '};\n' +
    'elements.statusMessage = { textContent: "", className: "" };\n' +
    'document.body.removeChild = function () {};\n' +
    'elements.includeImagesCheckbox = { checked: false };\n' +
    'elements.includeAudioCheckbox = { checked: false };\n' +
    'elements.diaryModeCheckbox = { checked: false };\n' +
    'elements.notionPageSelect = null; elements.gdriveFolderSelect = null; elements.dropboxFolderSelect = null;\n' +
    'globalThis.__createdUrls = []; globalThis.__revokedUrls = [];\n' +
    'URL.createObjectURL = function (value) { const url = "blob:direct-pdf-test-" + (globalThis.__createdUrls.length + 1); globalThis.__createdUrls.push({ url: url, value: value }); return url; };\n' +
    'URL.revokeObjectURL = function (url) { globalThis.__revokedUrls.push(url); };\n' +
    'currentState.platform = "claude"; currentState.format = "markdown"; currentState.destination = "download";\n' +
    'currentState.user = "User"; currentState.ai = "Assistant"; currentState.threadName = "";\n' +
    'currentState.exportTheme = "default"; currentState.tabUrl = "' + URL_ORIGINAL + '";\n' +
    'exportInFlight = false; globalThis.__T = { handleExport: handleExport, handleVoiceCallsExport: handleVoiceCallsExport, collectPdfMediaRecords: collectPdfMediaRecords, fetchPdfMediaRecords: fetchPdfMediaRecords, dispatchPdfDownload: dispatchPdfDownload, fetchKindroidV2AudioRecords: fetchKindroidV2AudioRecords, readKindroidAudioBytes: readKindroidAudioBytes, normalizeKindroidV2AudioUrl: normalizeKindroidV2AudioUrl, hasMpegLayer3Frames: hasMpegLayer3Frames, kindroidAudioReceipt: kindroidAudioReceipt, resolveConversationTitle: resolveConversationTitle, formatConversation: formatConversation, generateFilename: generateFilename };');
  if (setup) evalInContext(bundle.context, setup);
  return {
    context: bundle.context,
    T: bundle.sandbox.__T,
    statuses: () => evalInContext(bundle.context, 'globalThis.__statuses'),
    objects: () => evalInContext(bundle.context, 'globalThis.__createdUrls'),
    revoked: () => evalInContext(bundle.context, 'globalThis.__revokedUrls')
  };
}

test('compat: PDF + every cloud destination is rejected before capture', () => {
  for (const [destination, name] of [['gdrive', 'Google Drive'], ['dropbox', 'Dropbox'], ['notion', 'Notion']]) {
    const reason = core.getFormatDestinationError('pdf', destination);
    assert.ok(reason);
    assert.match(reason, /PDF export saves a \.pdf file/);
    assert.match(reason, new RegExp('cannot upload to ' + name));
    assert.doesNotMatch(reason, /preview|print dialog|cloud button/i);
  }
});

test('compat: direct PDF download and bulk cloud pairs remain deliverable', () => {
  assert.equal(core.getFormatDestinationError('pdf', 'download'), null);
  assert.equal(core.getFormatDestinationError('pdf', ''), null);
  for (const destination of ['download', 'gdrive', 'dropbox']) {
    assert.equal(core.getFormatDestinationError('bulk', destination), null);
  }
  assert.match(core.getFormatDestinationError('bulk', 'notion'), /ZIP export to Notion/);
});

test('runtime: PDF+cloud preflight rejects before EXTRACT_CONVERSATION or storage', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: () => { throw new Error('capture must not run'); }
  });
  const bundle = makeBundle(chrome, "currentState.format = 'pdf'; currentState.destination = 'gdrive';");
  await bundle.T.handleExport();
  assert.equal(state.messages.length, 0);
  assert.equal(state.storageGets.length, 0);
  assert.equal(state.storageSets.length, 0);
  assert.equal(state.downloads.length, 0);
  assert.match(bundle.statuses().at(-1).message, /cannot upload to Google Drive/);
});

test('source: direct PDF path has no preview tab, storage, print, or stale claims', () => {
  const files = ['popup.js', 'popup.html', 'export-core.js', 'pdf-export.js'];
  const all = files.map((file) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')).join('\n').toLowerCase();
  for (const stale of ['pdf-print', 'pdfjob_', 'pdfexportdata', 'window.print', 'print preview']) {
    assert.equal(all.includes(stale), false, 'stale direct-PDF marker remains: ' + stale);
  }
  assert.match(fs.readFileSync(path.join(REPO_ROOT, 'popup.js'), 'utf8'), /chrome\.downloads\.download/);
  assert.match(fs.readFileSync(path.join(REPO_ROOT, 'popup.js'), 'utf8'), /filename,\s*\n/);
});

test('runtime: direct PDF invokes chrome.downloads.download with a .pdf Blob URL', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? Promise.resolve(OK_ENVELOPE) : Promise.resolve({ images: [] })
  });
  const bundle = makeBundle(chrome, "currentState.format = 'pdf'; currentState.threadName = 'Frozen Thread';");
  await bundle.T.handleExport();
  assert.equal(state.tabsCreated.length, 0);
  assert.equal(state.downloads.length, 1);
  assert.match(state.downloads[0].filename, /^Frozen_Thread_\d{4}-\d{2}-\d{2}_\d{9}_[a-z0-9]+\.pdf$/);
  assert.match(state.downloads[0].url, /^blob:/);
  const downloadedBlob = bundle.objects()[0].value;
  assert.equal(Buffer.from(await downloadedBlob.arrayBuffer()).subarray(0, 5).toString('ascii'), '%PDF-');
  assert.equal(state.storageGets.length, 0);
  assert.equal(state.storageSets.length, 0);
  assert.match(bundle.statuses().at(-1).message, /PDF download started/);
});

test('runtime: popup direct PDF downloads a long list item continued across pages', async () => {
  const firstItem = 'CALLER-BEGIN ' + Array.from({ length: 1400 }, (_, index) => 'callerword' + index).join(' ') + ' CALLER-END';
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? Promise.resolve({ metadata: { title: 'Long List', platform: 'chatgpt' },
        messages: [{ role: 'user', content: '1. ' + firstItem + '\n2. CALLER-SECOND-ITEM' }] })
      : Promise.resolve({ images: [] })
  });
  const bundle = makeBundle(chrome, "currentState.format = 'pdf';");
  await bundle.T.handleExport();
  assert.equal(state.downloads.length, 1);
  const pdfBlob = bundle.objects()[0].value;
  const text = directPdfText(await pdfBlob.arrayBuffer());
  assert.match(text, /CALLER-BEGIN/);
  assert.match(text, /CALLER-END/);
  assert.match(text, /CALLER-SECOND-ITEM/);
  assert.ok(text.indexOf('CALLER-END') < text.indexOf('CALLER-SECOND-ITEM'));
  assert.equal((text.match(/\b1\./g) || []).length, 1);
  assert.equal((text.match(/\b2\./g) || []).length, 1);
  assert.match(bundle.statuses().at(-1).message, /PDF download started/);
});

test('runtime: partial capture remains visible in the PDF and download receipt', async () => {
  const partial = {
    metadata: {
      title: 'Partial Thread', platform: 'claude',
      coverage: { partial: true, complete: false, usable: 1, unresolved: 1 }
    },
    messages: [
      { role: 'user', content: 'captured text' },
      { role: 'assistant', content: '', captureStatus: 'unresolved' }
    ]
  };
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    withOnChanged: true,
    sendMessageHandler: () => Promise.resolve(partial)
  });
  const bundle = makeBundle(chrome, "currentState.format = 'pdf';");
  await bundle.T.handleExport();
  assert.equal(state.downloads.length, 1);
  const pdfBlob = bundle.objects()[0].value;
  const text = directPdfText(await pdfBlob.arrayBuffer());
  assert.match(text, /Capture status: PARTIAL/);
  assert.match(text, /Usable messages: 1 of 2 captured turns/);
  assert.match(bundle.statuses().at(-1).message, /partial capture/);
  state.changedListeners[0]({ id: 1, state: { current: 'complete' } });
  assert.match(bundle.statuses().at(-1).message, /partial capture/);
});

test('runtime: direct PDF passes frozen theme and platform, despite later state mutation', async () => {
  let resolveExtract;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? new Promise((resolve) => { resolveExtract = resolve; }) : Promise.resolve({ images: [] })
  });
  const bundle = makeBundle(chrome, `
    currentState.format = 'pdf';
    currentState.platform = 'chatgpt';
    currentState.exportTheme = 'cinderace';
    globalThis.__pdfCalls = [];
    const __realGeneratePdf = CinderACEPdfExport.generateConversationPdf;
    CinderACEPdfExport.generateConversationPdf = async function (data, options) {
      globalThis.__pdfCalls.push({ dataPlatform: data.metadata.platform, options: {
        exportTheme: options.exportTheme, platform: options.platform
      }});
      return __realGeneratePdf(data, options);
    };
  `);
  const run = bundle.T.handleExport();
  await new Promise((resolve) => setImmediate(resolve));
  resolveExtract({ success: true, data: {
    metadata: { title: 'Mismatch', platform: 'claude' },
    messages: [{ role: 'user', content: 'frozen PDF' }]
  }});
  evalInContext(bundle.context, `currentState.platform = 'claude'; currentState.exportTheme = 'dark';`);
  await run;

  const call = evalInContext(bundle.context, 'globalThis.__pdfCalls[0]');
  assert.equal(call.dataPlatform, 'chatgpt');
  assert.equal(call.options.exportTheme, 'cinderace');
  assert.equal(call.options.platform, 'chatgpt');
  assert.equal(state.downloads.length, 1);
});

test('runtime: media collection retains explicit duplicate occurrences and current shapes', () => {
  const { chrome } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: () => Promise.resolve({})
  });
  const bundle = makeBundle(chrome);
  const records = bundle.T.collectPdfMediaRecords({
    metadata: { imageUrls: [{ url: 'https://meta.test/a.png' }], images: ['https://meta.test/b.jpg'], avatarUrl: 'https://meta.test/avatar.png' },
    messages: [{
      images: [{ url: 'https://same.test/a.png' }],
      imageUrl: 'https://same.test/a.png',
      attachments: [{ type: 'image', previewUrl: 'https://attachment.test/preview.jpg', imageUrl: 'https://attachment.test/full.jpg' }]
    }]
  });
  assert.equal(records.length, 8);
  assert.equal(new Set(records.map((record) => record.occurrenceId)).size, 8);
  assert.deepEqual(Array.from(records.slice(0, 4).map((record) => record.messageIndex)), [0, 0, 0, 0]);
  assert.ok(records.some((record) => record.kind === 'metadata.image' && record.messageIndex === null));
  assert.ok(records.some((record) => record.kind === 'metadata.avatarUrl'));
  assert.equal(records.filter((record) => record.url === 'https://same.test/a.png').length, 2,
    'duplicate URL occurrences must not be discarded');
});

test('runtime: media collection carries only the first primitive caption per occurrence', () => {
  const { chrome } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: () => Promise.resolve({})
  });
  const bundle = makeBundle(chrome);
  const records = bundle.T.collectPdfMediaRecords({ messages: [{ images: [
    { url: 'https://fixture.test/a.png', alt: '', description: 'description caption', prompt: 'ignored', name: 'ignored' },
    { url: 'https://fixture.test/b.png', alt: 'alt caption', description: 'ignored' },
    { url: 'https://fixture.test/c.png', name: 'name caption' }
  ] }] });
  assert.equal(records[0].caption, 'description caption');
  assert.equal(records[1].caption, 'alt caption');
  assert.equal(records[2].caption, 'name caption');
  assert.equal(records[0].ordinal, 1);
  assert.equal(records[1].ordinal, 2);
  assert.equal(records[2].ordinal, 3);
  assert.equal(records[0].displayLabel, 'Message image 1');
  assert.equal(records[1].displayLabel, 'Message image 2');
  assert.equal(records[2].displayLabel, 'Message image 3');
});

test('runtime: media occurrence ordinals are reserved before missing-URL filtering', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => Promise.resolve({
      images: msg.urls.map((url, index) => ({ index, type: 'image/png', error: 'fixture skip' }))
    })
  });
  const bundle = makeBundle(chrome);
  const records = bundle.T.collectPdfMediaRecords({ messages: [{ images: [
    { url: 'https://fixture.test/valid-a.png' }, {},
    { url: 'https://fixture.test/valid-c.png' }
  ] }] });
  assert.deepEqual(Array.from(records, (record) => record.ordinal), [1, 2, 3]);
  assert.equal(records[1].url, '');
  assert.match(records[1].error, /not attempted/);
  const fetched = await bundle.T.fetchPdfMediaRecords({ tab: { id: 5, url: URL_ORIGINAL } }, records);
  assert.deepEqual(Array.from(fetched, (record) => record.ordinal), [1, 2, 3]);
  assert.equal(fetched[1].error.includes('not attempted'), true);
  assert.deepEqual(state.messages.filter((entry) => entry.msg.command === 'FETCH_IMAGES')
    .flatMap((entry) => entry.msg.urls), ['https://fixture.test/valid-a.png', 'https://fixture.test/valid-c.png']);
});

test('runtime: media URL dispatch is capped and concurrency is bounded', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => Promise.resolve({ images: msg.urls.map((url, index) => ({ index, type: 'image/png', error: 'fixture skip' })) })
  });
  const bundle = makeBundle(chrome);
  const snapshot = { tab: { id: 5, url: URL_ORIGINAL, title: 'Chat' } };
  const maxUrls = require('../pdf-export.js').limits.MAX_PDF_MEDIA_URLS;
  const records = Array.from({ length: maxUrls + 5 }, (_, index) => ({
    messageIndex: 0, attachmentIndex: index, kind: 'msg.images', url: 'https://img.test/' + index + '.png', occurrenceId: 'occ-' + index
  }));
  const fetched = await bundle.T.fetchPdfMediaRecords(snapshot, records);
  const fetchCalls = state.messages.filter((entry) => entry.msg.command === 'FETCH_IMAGES');
  assert.equal(fetchCalls.reduce((sum, entry) => sum + entry.msg.urls.length, 0), maxUrls);
  assert.ok(fetchCalls.every((entry) => entry.msg.urls.length <= require('../pdf-export.js').limits.MAX_MEDIA_FETCH_CONCURRENCY));
  assert.equal(fetched.length, maxUrls + 5);
  assert.equal(fetched.filter((entry) => entry.error && /URL limit/.test(entry.error)).length, 5);
});

test('runtime: navigation during pending FETCH_IMAGES aborts before any PDF download', async () => {
  let resolveImages;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return Promise.resolve({ success: true, data: {
        metadata: { title: 'Race' }, messages: [{ role: 'user', content: 'race', images: [{ url: 'https://race.test/a.png' }] }]
      }});
      if (msg.command === 'FETCH_IMAGES') return new Promise((resolve) => { resolveImages = resolve; });
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome, "currentState.format = 'pdf'; elements.includeImagesCheckbox = { checked: true };");
  const run = bundle.T.handleExport();
  await new Promise((resolve) => setImmediate(resolve));
  state.tabsById[5] = { id: 5, windowId: 1, url: 'https://claude.ai/chat/navigated', title: 'Other' };
  resolveImages({ images: [{ index: 0, type: 'image/png', error: 'late fixture result' }] });
  await run;
  assert.equal(state.downloads.length, 0);
  assert.equal(state.messages.filter((entry) => entry.msg.command === 'FETCH_IMAGES').length, 1);
  assert.match(bundle.statuses().at(-1).message, /source page changed/i);
});

test('runtime: navigation during a later bounded FETCH_IMAGES batch also aborts', async () => {
  let fetchCalls = 0;
  let resolveSecondBatch;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return Promise.resolve({ success: true, data: {
        metadata: { title: 'Batch Race' },
        messages: [{ role: 'user', content: 'batch-race', images: [
          { url: 'https://batch.test/1.png' }, { url: 'https://batch.test/2.png' },
          { url: 'https://batch.test/3.png' }, { url: 'https://batch.test/4.png' }
        ] }]
      }});
      if (msg.command !== 'FETCH_IMAGES') return Promise.resolve({});
      fetchCalls++;
      const response = { images: msg.urls.map((url, index) => ({
        index, type: 'image/png', base64: 'data:image/png;base64,' + TEST_PNG_BASE64
      })) };
      if (fetchCalls === 2) return new Promise((resolve) => { resolveSecondBatch = () => resolve(response); });
      return Promise.resolve(response);
    }
  });
  const bundle = makeBundle(chrome, "currentState.format = 'pdf'; elements.includeImagesCheckbox = { checked: true };");
  const run = bundle.T.handleExport();
  while (!resolveSecondBatch) await new Promise((resolve) => setImmediate(resolve));
  state.tabsById[5] = { id: 5, windowId: 1, url: 'https://claude.ai/chat/batch-navigated', title: 'Other' };
  resolveSecondBatch();
  await run;
  assert.equal(fetchCalls, 2, 'the test must reach the later bounded batch');
  assert.equal(state.downloads.length, 0);
  assert.match(bundle.statuses().at(-1).message, /source page changed/i);
});

test('runtime: single PDF keeps Include Images opt-in when the toggle is off', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? Promise.resolve({
        success: true,
        data: {
          metadata: { title: 'Single Toggle', platform: 'claude', date: '2026-09-12' },
          messages: [{ role: 'user', content: 'single toggle', images: [{ url: 'https://single.test/image.png' }] }]
        }
      }) : Promise.resolve({})
  });
  let sourceChecks = 0;
  const originalGet = chrome.tabs.get;
  chrome.tabs.get = (tabId) => {
    sourceChecks++;
    if (sourceChecks === 2) state.tabsById[5] = { id: 5, windowId: 1, url: 'https://claude.ai/chat/changed', title: 'Changed' };
    return originalGet(tabId);
  };
  const bundle = makeBundle(chrome, "currentState.format = 'pdf';");
  await bundle.T.handleExport();
  assert.equal(sourceChecks, 2);
  assert.equal(state.messages.filter((entry) => entry.msg.command === 'FETCH_IMAGES').length, 0,
    'single-file PDF still respects the unchecked Include Images option');
  assert.equal(state.downloads.length, 0);
  assert.match(bundle.statuses().at(-1).message, /source page changed/i);
});

test('runtime: final source check after generation prevents delivery race', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? Promise.resolve(OK_ENVELOPE) : Promise.resolve({})
  });
  let sourceChecks = 0;
  const originalGet = chrome.tabs.get;
  chrome.tabs.get = (tabId) => {
    sourceChecks++;
    if (sourceChecks === 3) state.tabsById[5] = { id: 5, windowId: 1, url: 'https://claude.ai/chat/changed-after-pdf', title: 'Changed' };
    return originalGet(tabId);
  };
  const bundle = makeBundle(chrome, "currentState.format = 'pdf';");
  await bundle.T.handleExport();
  assert.equal(sourceChecks, 3);
  assert.equal(state.downloads.length, 0);
  assert.match(bundle.statuses().at(-1).message, /source page changed/i);
});

test('runtime: onChanged completion reports complete and revokes the object URL', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    withOnChanged: true,
    sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? Promise.resolve(OK_ENVELOPE) : Promise.resolve({ images: [] })
  });
  const bundle = makeBundle(chrome, "currentState.format = 'pdf';");
  await bundle.T.handleExport();
  const id = state.downloads.length;
  assert.equal(bundle.revoked().length, 0, 'URL stays live until completion event');
  state.changedListeners[0]({ id, state: { current: 'complete' } });
  assert.deepEqual(Array.from(bundle.revoked()), ['blob:direct-pdf-test-1']);
  assert.match(bundle.statuses().at(-1).message, /PDF download complete/);
  assert.equal(state.removedListeners.length, 1);
});

test('runtime: onChanged interruption reports failure and revokes the object URL', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    withOnChanged: true,
    sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? Promise.resolve(OK_ENVELOPE) : Promise.resolve({ images: [] })
  });
  const bundle = makeBundle(chrome, "currentState.format = 'pdf';");
  await bundle.T.handleExport();
  state.changedListeners[0]({ id: state.downloads[0].id || 1, error: { current: 'NETWORK_FAILED' }, state: { current: 'interrupted' } });
  assert.deepEqual(Array.from(bundle.revoked()), ['blob:direct-pdf-test-1']);
  assert.match(bundle.statuses().at(-1).message, /PDF download interrupted/);
});

test('runtime: synchronous download throw and callback error revoke the object URL', async () => {
  for (const behavior of [{ throw: 'API throw' }, { callbackError: 'callback failure' }]) {
    const { chrome, state } = makeChromeStub({
      activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
      downloadBehavior: behavior,
      sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
        ? Promise.resolve(OK_ENVELOPE) : Promise.resolve({ images: [] })
    });
    const bundle = makeBundle(chrome, "currentState.format = 'pdf';");
    await bundle.T.handleExport();
    assert.equal(state.downloads.length, 1);
    assert.deepEqual(Array.from(bundle.revoked()), ['blob:direct-pdf-test-1']);
    assert.match(bundle.statuses().at(-1).message, /PDF error|PDF download failed|API throw|callback failure/);
  }
});

test('runtime: missing onChanged uses bounded cleanup and an honest pending receipt', async () => {
  const { chrome } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: () => Promise.resolve({})
  });
  const bundle = makeBundle(chrome);
  const timers = [];
  evalInContext(bundle.context, 'globalThis.__pdfTimers = []; globalThis.setTimeout = function (fn) { globalThis.__pdfTimers.push(fn); return globalThis.__pdfTimers.length; };');
  await bundle.T.dispatchPdfDownload(new Blob(['%PDF-test']), 'fallback.pdf');
  assert.equal(bundle.revoked().length, 0);
  assert.match(bundle.statuses().at(-1).message, /completion events unavailable/);
  evalInContext(bundle.context, 'globalThis.__pdfTimers.shift()();');
  assert.deepEqual(Array.from(bundle.revoked()), ['blob:direct-pdf-test-1']);
  assert.match(bundle.statuses().at(-1).message, /still pending|cleanup ran/);
});

test('runtime: duplicate PDF clicks remain guarded', async () => {
  let resolveCapture;
  let resolveExtractionDispatched;
  const extractionDispatched = new Promise((resolve) => { resolveExtractionDispatched = resolve; });
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') {
        resolveExtractionDispatched();
        return new Promise((resolve) => { resolveCapture = resolve; });
      }
      return Promise.resolve({ images: [] });
    }
  });
  const bundle = makeBundle(chrome, "currentState.format = 'pdf';");
  const first = bundle.T.handleExport();
  const second = bundle.T.handleExport();
  assert.match(bundle.statuses().at(-1).message, /already in progress/);
  await second;
  await extractionDispatched;
  assert.equal(state.messages.filter((entry) => entry.msg.command === 'EXTRACT_CONVERSATION').length, 1);
  resolveCapture(OK_ENVELOPE);
  await first;
  assert.equal(state.downloads.length, 1);
});

test('runtime: source navigation stops direct PDF before generation and download', async () => {
  let resolveCapture;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? new Promise((resolve) => { resolveCapture = resolve; }) : Promise.resolve({ images: [] })
  });
  const bundle = makeBundle(chrome, "currentState.format = 'pdf';");
  const run = bundle.T.handleExport();
  await new Promise((resolve) => setImmediate(resolve));
  state.tabsById[5] = { id: 5, windowId: 1, url: 'https://claude.ai/chat/other', title: 'Other' };
  resolveCapture(OK_ENVELOPE);
  await run;
  assert.equal(state.downloads.length, 0);
  assert.match(bundle.statuses().at(-1).message, /source page changed/i);
});

test('runtime: bulk uses real JSZip, contains seven format files, and embeds parseable PDF', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return Promise.resolve({
        success: true,
        data: {
          metadata: { title: 'Ignored Metadata Title', platform: 'claude', date: '2026-09-12' },
          messages: [{ role: 'user', content: 'BULK-PDF-ANCHOR 🔥 → ☢️ 😂 ● ≈ ─ │ ╭', images: [{ url: 'https://bulk.test/a.png' }] }]
        }
      });
      if (msg.command === 'FETCH_IMAGES') return Promise.resolve({ images: msg.urls.map((url, index) => ({
        index, type: 'image/png', base64: 'data:image/png;base64,' + TEST_PNG_BASE64
      })) });
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome, "currentState.format = 'bulk'; currentState.threadName = 'Frozen Bulk'; elements.includeImagesCheckbox = { checked: false };", RealJSZip);
  await bundle.T.handleExport();
  assert.equal(state.downloads.length, 0, 'bulk retains its existing anchor download path');
  const imageFetchCalls = state.messages.filter((entry) => entry.msg.command === 'FETCH_IMAGES');
  assert.equal(imageFetchCalls.length, 1, 'bulk fetches captured images even when Include Images is unchecked');
  assert.equal(imageFetchCalls[0].msg.records.length, 1);
  assert.equal(imageFetchCalls[0].msg.records[0].kind, 'msg.images');
  const zipObject = bundle.objects().at(-1);
  assert.ok(zipObject, 'bulk must create a ZIP object URL: ' + JSON.stringify(bundle.statuses()));
  const zipBlob = zipObject.value;
  const zip = await RealJSZip.loadAsync(await zipBlob.arrayBuffer());
  const names = Object.keys(zip.files);
  const formatNames = names.filter((name) => !name.startsWith('images/'));
  assert.equal(formatNames.length, 7);
  assert.deepEqual(formatNames.sort(), [
    'Frozen_Bulk_' + new Date().toISOString().split('T')[0] + '.html',
    'Frozen_Bulk_' + new Date().toISOString().split('T')[0] + '.json',
    'Frozen_Bulk_' + new Date().toISOString().split('T')[0] + '.jsonl',
    'Frozen_Bulk_' + new Date().toISOString().split('T')[0] + '.md',
    'Frozen_Bulk_' + new Date().toISOString().split('T')[0] + '.no_thinking.jsonl',
    'Frozen_Bulk_' + new Date().toISOString().split('T')[0] + '.pdf',
    'Frozen_Bulk_' + new Date().toISOString().split('T')[0] + '.txt'
  ].sort());
  const pdfBytes = await zip.file(formatNames.find((name) => name.endsWith('.pdf'))).async('uint8array');
  assert.equal(Buffer.from(pdfBytes).subarray(0, 5).toString('ascii'), '%PDF-');
  assert.match(Buffer.from(pdfBytes).toString('latin1'), /\/Subtype\s*\/Image/,
    'bulk PDF embeds the validated captured image independent of the checkbox');
  const parsed = await PDFLib.PDFDocument.load(pdfBytes);
  assert.ok(parsed.getPageCount() >= 1);
  assert.ok(pdfBytes.length > 100000, 'ZIP must contain the embedded emoji font');
  assert.match(await zip.file(formatNames.find((name) => name.endsWith('.md'))).async('string'), /🔥 → ☢️ 😂 ● ≈ ─ │ ╭/);
  const html = await zip.file(formatNames.find((name) => name.endsWith('.html'))).async('string');
  assert.match(html, /<img src="images\/image_001\.png"/,
    'bulk HTML points at its validated companion image');
  assert.ok(names.includes('images/image_001.png'), 'bulk ZIP includes the captured image asset');
});

test('runtime: bulk PDF passes frozen theme and platform, despite later state mutation', async () => {
  let resolveExtract;
  const { chrome } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? new Promise((resolve) => { resolveExtract = resolve; }) : Promise.resolve({ images: [] })
  });
  const bundle = makeBundle(chrome, `
    currentState.format = 'bulk';
    currentState.platform = 'qwen';
    currentState.exportTheme = 'platform';
    globalThis.__pdfCalls = [];
    const __realGeneratePdf = CinderACEPdfExport.generateConversationPdf;
    CinderACEPdfExport.generateConversationPdf = async function (data, options) {
      globalThis.__pdfCalls.push({ dataPlatform: data.metadata.platform, options: {
        exportTheme: options.exportTheme, platform: options.platform
      }});
      return __realGeneratePdf(data, options);
    };
  `);
  const run = bundle.T.handleExport();
  await new Promise((resolve) => setImmediate(resolve));
  resolveExtract({ success: true, data: {
    metadata: { title: 'Bulk mismatch', platform: 'claude' },
    messages: [{ role: 'user', content: 'frozen bulk PDF' }]
  }});
  evalInContext(bundle.context, `currentState.platform = 'claude'; currentState.exportTheme = 'dark';`);
  await run;

  const call = evalInContext(bundle.context, 'globalThis.__pdfCalls[0]');
  assert.equal(call.dataPlatform, 'qwen');
  assert.equal(call.options.exportTheme, 'platform');
  assert.equal(call.options.platform, 'qwen');
});

test('runtime: bulk HTML dispatch retains frozen theme and platform despite metadata and live-state drift', async () => {
  let resolveExtract;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? new Promise((resolve) => { resolveExtract = resolve; }) : Promise.resolve({ images: [] })
  });
  const bundle = makeBundle(chrome, `
    currentState.format = 'bulk';
    currentState.platform = 'qwen';
    currentState.exportTheme = 'cinderace';
    globalThis.__bulkHtmlCalls = [];
    const __realFormatConversation = formatConversation;
    formatConversation = function (conversation, format, fetchedImages, overrides) {
      if (format === 'html') globalThis.__bulkHtmlCalls.push({
        metadataPlatform: conversation.metadata.platform,
        platform: overrides.platform,
        exportTheme: overrides.exportTheme
      });
      return __realFormatConversation(conversation, format, fetchedImages, overrides);
    };
  `, RealJSZip);
  const run = bundle.T.handleExport();
  await new Promise((resolve) => setImmediate(resolve));
  resolveExtract({ success: true, data: {
    metadata: { title: 'Bulk HTML mismatch', platform: 'claude' },
    messages: [{ role: 'user', content: 'bulk HTML frozen' }]
  }});
  evalInContext(bundle.context, `currentState.platform = 'claude'; currentState.exportTheme = 'dark';`);
  await run;

  const call = evalInContext(bundle.context, 'globalThis.__bulkHtmlCalls[0]');
  assert.equal(call.metadataPlatform, 'claude');
  assert.equal(call.platform, 'qwen');
  assert.equal(call.exportTheme, 'cinderace');
  assert.equal(state.downloads.length, 0);
  const zip = await RealJSZip.loadAsync(await bundle.objects().at(-1).value.arrayBuffer());
  const htmlName = Object.keys(zip.files).find((name) => name.endsWith('.html'));
  const html = await zip.file(htmlName).async('string');
  assert.match(html, /#090807/);
  assert.match(html, /Platform:<\/strong> qwen/);
});

test('runtime: diary and memory HTML dispatch retain frozen theme/platform after live UI drift', async () => {
  for (const fixture of [
    {
      label: 'diary', platform: 'chatgpt', theme: 'dark',
      metadata: { title: 'Diary mismatch', platform: 'claude', contentType: 'diary', dayTitle: 'Monday' },
      messages: [{ entryNumber: 1, content: 'diary frozen' }],
      setup: "elements.diaryModeCheckbox.checked = true;"
    },
    {
      label: 'memory', platform: 'deepseek', theme: 'platform',
      metadata: { title: 'Memory mismatch', platform: 'claude', contentType: 'memory' },
      messages: [{ category: 'Facts', facts: ['memory frozen'] }],
      setup: ''
    }
  ]) {
    let resolveExtract;
    const { chrome } = makeChromeStub({
      activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
      sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
        ? new Promise((resolve) => { resolveExtract = resolve; }) : Promise.resolve({ images: [] })
    });
    const bundle = makeBundle(chrome, `
      currentState.format = 'html';
      currentState.platform = '${fixture.platform}';
      currentState.exportTheme = '${fixture.theme}';
      ${fixture.setup}
      globalThis.__specialHtmlCalls = [];
      const __realDiaryHtml = formatDiaryAsHTML;
      const __realMemoryHtml = formatMemoryAsHTML;
      formatDiaryAsHTML = function (messages, metadata, overrides) {
        globalThis.__specialHtmlCalls.push({ kind: 'diary', metadataPlatform: metadata.platform,
          platform: overrides.platform, exportTheme: overrides.exportTheme });
        return __realDiaryHtml(messages, metadata, overrides);
      };
      formatMemoryAsHTML = function (messages, metadata, overrides) {
        globalThis.__specialHtmlCalls.push({ kind: 'memory', metadataPlatform: metadata.platform,
          platform: overrides.platform, exportTheme: overrides.exportTheme });
        return __realMemoryHtml(messages, metadata, overrides);
      };
    `);
    const run = bundle.T.handleExport();
    await new Promise((resolve) => setImmediate(resolve));
    resolveExtract({ success: true, data: {
      metadata: fixture.metadata, messages: fixture.messages
    }});
    evalInContext(bundle.context, `currentState.platform = 'claude'; currentState.exportTheme = 'default'; elements.diaryModeCheckbox.checked = false;`);
    await run;

    const call = evalInContext(bundle.context, 'globalThis.__specialHtmlCalls[0]');
    assert.equal(call.kind, fixture.label);
    assert.equal(call.metadataPlatform, 'claude');
    assert.equal(call.platform, fixture.platform);
    assert.equal(call.exportTheme, fixture.theme);
  }
});

test('runtime: bulk ZIP admits only validated media with monotonic names across batches', async () => {
  const records = Array.from({ length: 33 }, (_, index) => ({
    url: 'https://bulk.test/duplicate.png',
    type: 'generated',
    name: 'duplicate-' + index
  }));
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return Promise.resolve({
        success: true,
        data: {
          metadata: { title: 'Bulk Media', platform: 'claude', date: '2026-09-12' },
          messages: [{ role: 'user', content: 'bulk media', images: records }]
        }
      });
      if (msg.command === 'FETCH_IMAGES') return Promise.resolve({ images: msg.urls.map((url, index) => {
        const globalIndex = state.messages.filter((entry) => entry.msg.command === 'FETCH_IMAGES')
          .reduce((total, entry) => total + entry.msg.urls.length, 0) - msg.urls.length + index;
        const normalizedSize = Buffer.from(TEST_PNG_BASE64, 'base64').length;
        const sourceSize = 1234;
        if (globalIndex === 31) return { index, type: 'image/png', sourceType: 'image/webp',
          sourceSize, size: 4, bytesConsumed: sourceSize + 4, base64: 'data:image/png;base64,AAAA' };
        if (globalIndex === 32) return { index, type: 'image/png', sourceType: 'image/webp',
          sourceSize, size: 8000000, bytesConsumed: sourceSize + 8000000,
          base64: 'data:image/png;base64,' + 'A'.repeat(8000000) };
        return { index, type: 'image/png', sourceType: 'image/webp', sourceSize,
          size: normalizedSize, bytesConsumed: sourceSize + normalizedSize,
          base64: 'data:image/png;base64,' + TEST_PNG_BASE64 };
      }) });
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome, "currentState.format = 'bulk'; currentState.threadName = 'Validated Bulk'; elements.includeImagesCheckbox = { checked: true };", RealJSZip);
  await bundle.T.handleExport();
  const mediaCalls = state.messages.filter((entry) => entry.msg.command === 'FETCH_IMAGES');
  assert.ok(mediaCalls.length >= 2, 'fixture crosses the bounded media batch boundary');
  const limits = require('../pdf-export.js').limits;
  const firstBatchConsumed = mediaCalls[0].msg.records.length *
    (1234 + Buffer.from(TEST_PNG_BASE64, 'base64').length);
  assert.equal(mediaCalls[0].msg.maxTotalBytes, limits.MAX_TOTAL_MEDIA_BYTES);
  assert.equal(mediaCalls[1].msg.maxTotalBytes, limits.MAX_TOTAL_MEDIA_BYTES - firstBatchConsumed,
    'the next FETCH_IMAGES batch receives source plus normalized PNG bytes already consumed');
  const zipObject = bundle.objects().at(-1);
  assert.ok(zipObject, 'bulk media fixture must create a ZIP');
  const zip = await RealJSZip.loadAsync(await zipObject.value.arrayBuffer());
  const names = Object.keys(zip.files);
  assert.equal(names.filter((name) => !name.startsWith('images/')).length, 7,
    'bulk must retain exactly seven format files');
  const bulkHtmlName = names.find((name) => name.endsWith('.html'));
  const bulkHtml = await zip.file(bulkHtmlName).async('string');
  assert.ok(!bulkHtml.includes('data:image/png;base64,AAAA'),
    'rejected bulk media must not be embedded in HTML');
  const imageNames = names.filter((name) => name.startsWith('images/') && !zip.files[name].dir).sort();
  assert.equal(imageNames.length, 30, 'only the first 30 validated images may enter the ZIP');
  assert.equal(new Set(imageNames).size, imageNames.length, 'duplicate batch indices must not overwrite files');
  assert.deepEqual(imageNames.slice(0, 2), ['images/image_001.png', 'images/image_002.png']);
  assert.equal(imageNames.at(-1), 'images/image_030.png');
  for (const name of imageNames) {
    const bytes = await zip.file(name).async('uint8array');
    assert.equal(Buffer.from(bytes).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  }
  const statuses = bundle.statuses().map((status) => status.message || status.m || '');
  assert.ok(statuses.some((message) => /media skipped/.test(message)), 'skipped media must be in the receipt');
});

test('runtime: standard HTML image export uses validated media and reports skips', async () => {
  const { chrome } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return Promise.resolve({
        success: true,
        data: {
          metadata: { title: 'Standard Media', platform: 'claude', date: '2026-09-12' },
          messages: [{ role: 'user', content: 'standard image', images: [
            { url: 'https://standard.test/valid-a.png' },
            { url: 'https://standard.test/corrupt-b.png' },
            { url: 'https://standard.test/valid-c.png' }
          ] }]
        }
      });
      if (msg.command === 'FETCH_IMAGES') return Promise.resolve({ images: msg.urls.map((url, index) => {
        if (index === 1) {
          return { index, type: 'image/png', base64: 'data:image/png;base64,' + Buffer.from(
            Uint8Array.from(Buffer.from(TEST_PNG_BASE64, 'base64')).slice(0, 24)
          ).toString('base64') };
        }
        return { index, type: 'image/png', base64: 'data:image/png;base64,' + TEST_PNG_BASE64 };
      }) });
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome, "currentState.format = 'html'; elements.includeImagesCheckbox = { checked: true };", RealJSZip);
  await bundle.T.handleExport();
  const zipObject = bundle.objects().at(-1);
  assert.ok(zipObject, 'valid standard media must not silently fall back to conversation-only output');
  const zip = await RealJSZip.loadAsync(await zipObject.value.arrayBuffer());
  const htmlName = Object.keys(zip.files).find((name) => name.endsWith('.html'));
  assert.ok(htmlName);
  const html = await zip.file(htmlName).async('string');
  assert.ok(html.includes('images/image_001.png'), 'valid A must use its own companion file');
  assert.ok(html.includes('images/image_002.png'), 'valid C must use its own companion file');
  assert.ok(!html.includes('images/image_003.png'), 'skipped B must not consume a nonexistent fallback');
  assert.match(html, /Image unavailable:/);
  assert.equal((html.match(/<img /g) || []).length, 2, 'only validated A and C may render as images');
  assert.ok(!html.includes('data:image/png;base64'), 'the rejected bytes must not be embedded in HTML');
  assert.ok(Object.keys(zip.files).includes('images/image_001.png'));
  assert.ok(Object.keys(zip.files).includes('images/image_002.png'));
  assert.ok(!Object.keys(zip.files).includes('images/image_003.png'));
  const statuses = bundle.statuses().map((status) => status.message || status.m || '');
  assert.ok(statuses.some((message) => /media skipped/.test(message)), 'standard media skips must be visible');
});

test('runtime: standard Markdown ZIP keeps occurrence-local media and skips corrupt bytes', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return Promise.resolve({
        success: true,
        data: {
          metadata: { title: 'Standard Markdown Media', platform: 'claude', date: '2026-09-12' },
          messages: [{ role: 'user', content: 'standard markdown image', images: [
            { url: 'https://standard.test/valid-a.png' },
            { url: 'https://standard.test/corrupt-b.png' },
            { url: 'https://standard.test/valid-c.png' }
          ] }]
        }
      });
      if (msg.command === 'FETCH_IMAGES') return Promise.resolve({ images: msg.urls.map((url, index) => {
        if (index === 1) return { index, type: 'image/png', base64: 'data:image/png;base64,' +
          Buffer.from(Uint8Array.from(Buffer.from(TEST_PNG_BASE64, 'base64')).slice(0, 24)).toString('base64') };
        return { index, type: 'image/png', base64: 'data:image/png;base64,' + TEST_PNG_BASE64 };
      }) });
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome, "currentState.format = 'markdown'; elements.includeImagesCheckbox = { checked: true };", RealJSZip);
  await bundle.T.handleExport();
  const zipObject = bundle.objects().at(-1);
  assert.ok(zipObject, 'valid standard Markdown media must create a ZIP');
  const zip = await RealJSZip.loadAsync(await zipObject.value.arrayBuffer());
  const markdownName = Object.keys(zip.files).find((name) => name.endsWith('.md'));
  const markdown = await zip.file(markdownName).async('string');
  assert.ok(markdown.includes('images/image_001.png'), 'valid A must use its own companion file');
  assert.ok(markdown.includes('images/image_002.png'), 'valid C must use its own companion file');
  assert.ok(!markdown.includes('images/image_003.png'), 'skipped B must not consume a guessed filename');
  assert.match(markdown, /Image skipped:/);
  assert.ok(!markdown.includes('AAAA'), 'the rejected PNG bytes must not enter Markdown');
  const imageNames = Object.keys(zip.files).filter((name) => name.startsWith('images/') && !zip.files[name].dir);
  assert.deepEqual(imageNames.sort(), ['images/image_001.png', 'images/image_002.png']);
  assert.ok(state.messages.some((entry) => entry.msg.command === 'FETCH_IMAGES'));
});

test('runtime: PDF generation uses frozen names/thread settings', async () => {
  let resolveCapture;
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Chat' },
    sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? new Promise((resolve) => { resolveCapture = resolve; }) : Promise.resolve({ images: [] })
  });
  const bundle = makeBundle(chrome, "currentState.format = 'pdf'; currentState.threadName = 'Frozen Thread';");
  const run = bundle.T.handleExport();
  await new Promise((resolve) => setImmediate(resolve));
  evalInContext(bundle.context, "currentState.threadName = 'MUTATED'; currentState.user = 'Hacked';");
  resolveCapture(OK_ENVELOPE);
  await run;
  assert.match(state.downloads[0].filename, /^Frozen_Thread_/);
  assert.equal(state.messages[0].msg.names.user, 'User');
});

test('runtime: Replika diary and memory PDF routes retain frozen theme/platform provenance', async () => {
  for (const fixture of [
    {
      contentType: 'diary',
      messages: [
        { role: 'system', isDayHeader: true, content: '── Tuesday ──' },
        { role: 'user', content: 'DIARY-RUNTIME-ENTRY' }
      ],
      marker: 'DIARY-RUNTIME-ENTRY'
    },
    {
      contentType: 'memory',
      messages: [
        { category: 'RUNTIME-FACTS', facts: ['MEMORY-RUNTIME-FACT'] }
      ],
      marker: 'MEMORY-RUNTIME-FACT'
    }
  ]) {
    const { chrome, state } = makeChromeStub({
      activeTab: { id: 5, windowId: 1, url: URL_ORIGINAL, title: 'Replika' },
      sendMessageHandler: (tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
        ? Promise.resolve({ metadata: { title: fixture.contentType, platform: 'replika', contentType: fixture.contentType },
          messages: fixture.messages }) : Promise.resolve({ images: [] })
    });
    const bundle = makeBundle(chrome,
      "currentState.format = 'pdf'; currentState.platform = 'replika'; currentState.exportTheme = 'dark';" +
      "globalThis.__pdfArgs = []; const __realPdf = CinderACEPdfExport.generateConversationPdf;" +
      "CinderACEPdfExport.generateConversationPdf = async function (data, options) {" +
      "globalThis.__pdfArgs.push({ metadata: data.metadata, options: options }); return __realPdf(data, options); };");
    await bundle.T.handleExport();
    const args = evalInContext(bundle.context, 'globalThis.__pdfArgs[0]');
    assert.equal(args.options.platform, 'replika');
    assert.equal(args.options.exportTheme, 'dark');
    assert.equal(args.metadata.contentType, fixture.contentType);
    const pdfBlob = bundle.objects().at(-1)?.value;
    assert.ok(pdfBlob, fixture.contentType + ' PDF must be delivered');
    const pdfBytes = new Uint8Array(await pdfBlob.arrayBuffer());
    assert.equal(Buffer.from(pdfBytes).subarray(0, 5).toString('ascii'), '%PDF-');
    assert.match(directPdfText(pdfBytes), new RegExp(fixture.marker));
    if (fixture.contentType === 'diary') assert.match(directPdfText(pdfBytes), /Tuesday/);
    if (fixture.contentType === 'memory') assert.match(directPdfText(pdfBytes), /RUNTIME-FACTS/);
    assert.equal(state.downloads.length, 1);
    assert.ok(bundle.statuses().every((status) => !/U\+2500/.test(status.message)));
    assert.ok(fixture.marker);
  }
});

function makeSyntheticMp3() {
  const bytes = new Uint8Array(834);
  const header = [0xff, 0xfb, 0x90, 0x64];
  bytes.set(header, 0);
  bytes.set(header, 417);
  return bytes;
}

function streamingAudioResponse(url, bytes, contentType = 'audio/mpeg') {
  let offset = 0;
  const chunkSize = 137;
  return {
    ok: true, status: 200, url,
    headers: { get(name) {
      if (name.toLowerCase() === 'content-type') return contentType;
      if (name.toLowerCase() === 'content-length') return String(bytes.length);
      return null;
    } },
    body: { getReader() { return {
      async read() {
        if (offset >= bytes.length) return { done: true };
        const value = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
        offset += value.length;
        return { done: false, value };
      },
      async cancel() {}
    }; } }
  };
}

test('runtime: Kindroid V2 audio ZIP verifies the captured row before and after fetch and accepts real MP3 frames', async () => {
  const source = 'https://storage.kindroid.ai/Users/synthetic/voice/clip.mp3?token=fixture';
  const messageId = 'v2-msg-synthetic-voice';
  const documentId = 'synthetic-kindroid-document';
  const mpeg = makeSyntheticMp3();
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: 'https://kindroid.ai/v2/chat/synthetic', title: 'Kindroid' },
    sendMessageHandler: (_tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return Promise.resolve({
        success: true,
        kindroidV2AudioBindings: [{ id: messageId, url: source, sourceDocumentId: documentId, ordinal: 0 }],
        data: {
          metadata: { platform: 'kindroid', captureRevision: 'kindroid-v2-dom-reader-v1', companionName: 'Synthetic Companion',
            audioFiles: [{ src: source, sender: 'Synthetic Companion', duration: '' }], warnings: [],
            coverage: { partial: false, complete: true } },
          messages: [{ role: 'assistant', kind: 'voice-note', isVoiceNote: true, hasAudio: true,
            audioUrl: source, content: '[Voice note — audio attachment; transcript unavailable]' }]
        }
      });
      if (msg.command === 'VERIFY_KINDROID_V2_AUDIO_SOURCES') {
        return Promise.resolve({ success: true, sourceDocumentId: documentId,
          records: msg.expected.map(item => ({ id: item.id, status: 'ready' })) });
      }
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome,
    "currentState.format = 'markdown'; currentState.platform = 'kindroid'; elements.includeAudioCheckbox = { checked: true };", RealJSZip);
  bundle.context.fetch = async (url, options) => {
    assert.equal(url, source);
    assert.equal(options.credentials, 'omit');
    return streamingAudioResponse(url, mpeg);
  };
  await bundle.T.handleExport();
  const verifyMessages = state.messages.filter(entry => entry.msg.command === 'VERIFY_KINDROID_V2_AUDIO_SOURCES');
  const zipBlob = bundle.objects().at(-1)?.value;
  const zip = zipBlob ? await RealJSZip.loadAsync(await zipBlob.arrayBuffer()) : null;
  const receipt = zip?.file('audio/receipt.txt') ? await zip.file('audio/receipt.txt').async('string') : '';
  assert.equal(verifyMessages.length, 2, 'the same native row/source is rechecked immediately before and after network fetch: ' +
    JSON.stringify({ statuses: bundle.statuses(), commands: state.messages.map(entry => entry.msg.command),
      receipt }));
  assert.deepEqual(verifyMessages.map(entry => entry.msg.sourceDocumentId), [documentId, documentId]);
  assert.equal(state.messages.filter(entry => entry.msg.command === 'EXTRACT_CONVERSATION').length, 1);
  assert.ok(zipBlob, 'a validated audio occurrence is delivered in a ZIP');
  const entries = Object.keys(zip.files).filter(name => !zip.files[name].dir);
  assert.ok(entries.includes('audio/audio_001.mp3'));
  assert.ok(entries.includes('audio/receipt.txt'));
  assert.match(await zip.file('audio/receipt.txt').async('string'), /audio_001\.mp3: included/);
  assert.deepEqual(Buffer.from(await zip.file('audio/audio_001.mp3').async('uint8array')), Buffer.from(mpeg));
  const markdownName = entries.find(name => name.endsWith('.md'));
  assert.doesNotMatch(await zip.file(markdownName).async('string'), /v2-msg-synthetic-voice|kindroidV2AudioBindings/,
    'native row IDs and private binding records never enter the export');
  assert.ok(bundle.T.hasMpegLayer3Frames(mpeg));
  assert.equal(bundle.T.hasMpegLayer3Frames(new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0])), false,
    'an ID3 header alone is not treated as an MP3 frame');
});

test('runtime: Kindroid V2 skips changed audio sources after fetch and places a truthful receipt in the ZIP', async () => {
  const source = 'https://storage.kindroid.ai/Users/synthetic/voice/clip.mp3';
  const messageId = 'v2-msg-synthetic-voice-changed';
  const documentId = 'synthetic-kindroid-document';
  let checks = 0;
  let fetchCount = 0;
  const { chrome } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: 'https://kindroid.ai/v2/chat/synthetic', title: 'Kindroid' },
    sendMessageHandler: (_tabId, msg) => {
      if (msg.command === 'EXTRACT_CONVERSATION') return Promise.resolve({
        kindroidV2AudioBindings: [{ id: messageId, url: source, sourceDocumentId: documentId, ordinal: 0 }],
        data: { metadata: { platform: 'kindroid', captureRevision: 'kindroid-v2-dom-reader-v1',
          audioFiles: [{ src: source }], warnings: [], coverage: { partial: false, complete: true } },
          messages: [{ role: 'assistant', kind: 'voice-note', isVoiceNote: true, audioUrl: source, content: '[Voice note]' }] }
      });
      if (msg.command === 'VERIFY_KINDROID_V2_AUDIO_SOURCES') {
        checks++;
        return Promise.resolve({ success: true, sourceDocumentId: documentId,
          records: msg.expected.map(item => ({ id: item.id, status: checks === 1 ? 'ready' : 'source-changed' })) });
      }
      return Promise.resolve({});
    }
  });
  const bundle = makeBundle(chrome,
    "currentState.format = 'markdown'; currentState.platform = 'kindroid'; elements.includeAudioCheckbox = { checked: true };", RealJSZip);
  bundle.context.fetch = async url => { fetchCount++; return streamingAudioResponse(url, makeSyntheticMp3()); };
  await bundle.T.handleExport();
  assert.equal(fetchCount, 1);
  assert.equal(checks, 2);
  const zipBlob = bundle.objects().at(-1)?.value;
  assert.ok(zipBlob);
  const zip = await RealJSZip.loadAsync(await zipBlob.arrayBuffer());
  const entries = Object.keys(zip.files);
  assert.ok(!entries.includes('audio/audio_001.mp3'), 'changed source bytes are not delivered');
  assert.match(await zip.file('audio/receipt.txt').async('string'), /skipped \(voice-note source changed during fetch\)/);
});

test('runtime: Kindroid V2 rejects HTML masquerading as audio and rechecks the row after the response', async () => {
  const source = 'https://storage.kindroid.ai/Users/synthetic/voice/error.mp3';
  const messageId = 'v2-msg-synthetic-mime';
  const documentId = 'synthetic-kindroid-document';
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: 'https://kindroid.ai/v2/chat/synthetic', title: 'Kindroid' },
    sendMessageHandler: (_tabId, msg) => msg.command === 'VERIFY_KINDROID_V2_AUDIO_SOURCES'
      ? Promise.resolve({ success: true, sourceDocumentId: documentId,
        records: msg.expected.map(item => ({ id: item.id, status: 'ready' })) }) : Promise.resolve({})
  });
  const bundle = makeBundle(chrome, '', RealJSZip);
  bundle.context.fetch = async url => ({
    ok: true, status: 200, url,
    headers: { get(name) { return name.toLowerCase() === 'content-type' ? 'text/html' : '5'; } },
    body: { getReader() { return { async read() { return { done: true }; }, async cancel() {} }; } }
  });
  const snapshot = core.freezeExportSnapshot({
    tab: { id: 5, url: 'https://kindroid.ai/v2/chat/synthetic' },
    settings: { platform: 'kindroid', format: 'markdown', names: { user: 'User', ai: 'Kindroid' } }
  });
  const result = await bundle.T.fetchKindroidV2AudioRecords(snapshot,
    [{ src: source }], [{ id: messageId, url: source, sourceDocumentId: documentId, ordinal: 0 }]);
  assert.equal(result.length, 1);
  assert.equal(result[0].error, 'audio response MIME type was unsupported');
  assert.equal(state.messages.filter(entry => entry.msg.command === 'VERIFY_KINDROID_V2_AUDIO_SOURCES').length, 2,
    'the source is rechecked even when the fetched response is rejected');
});

test('runtime: Kindroid V2 all-unavailable audio still produces an explicit zero-source ZIP receipt', async () => {
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: 'https://kindroid.ai/v2/chat/synthetic', title: 'Kindroid' },
    sendMessageHandler: (_tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? Promise.resolve({
        kindroidV2AudioFailures: [{ voiceOrdinal: 0, status: 'source-unavailable' }],
        data: { metadata: { platform: 'kindroid', captureRevision: 'kindroid-v2-dom-reader-v1', audioFiles: [],
          warnings: ['A Kindroid V2 voice-note source could not be verified.'],
          coverage: { partial: true, complete: false } },
          messages: [{ role: 'assistant', kind: 'voice-note', isVoiceNote: true, content: '[Voice note]', captureStatus: 'partial' }] }
      }) : Promise.resolve({})
  });
  const bundle = makeBundle(chrome,
    "currentState.format = 'markdown'; currentState.platform = 'kindroid'; elements.includeAudioCheckbox = { checked: true };", RealJSZip);
  await bundle.T.handleExport();
  assert.equal(state.messages.filter(entry => entry.msg.command === 'VERIFY_KINDROID_V2_AUDIO_SOURCES').length, 0);
  const zipBlob = bundle.objects().at(-1)?.value;
  assert.ok(zipBlob, 'the missing-source receipt must not disappear when no URL could be fetched');
  const zip = await RealJSZip.loadAsync(await zipBlob.arrayBuffer());
  assert.match(await zip.file('audio/receipt.txt').async('string'), /voice-note-001: skipped \(no verified audio source was exposed\)/);
  assert.equal(Object.keys(zip.files).some(name => name.startsWith('audio/audio_')), false);
});

test('runtime: failed Kindroid audio streams count received bytes and release/cancel the reader', async () => {
  let offset = 0;
  let consumed = 0;
  let cancelled = false;
  let released = false;
  const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4])];
  const bundle = makeBundle(makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: 'https://kindroid.ai/v2/chat/synthetic', title: 'Kindroid' },
    sendMessageHandler: () => Promise.resolve({})
  }).chrome, '');
  await assert.rejects(bundle.T.readKindroidAudioBytes({
    headers: { get() { return null; } },
    body: { getReader() { return {
      async read() { return offset < chunks.length ? { done: false, value: chunks[offset++] } : { done: true }; },
      async cancel() { cancelled = true; },
      releaseLock() { released = true; }
    }; } }
  }, 3, count => { consumed += count; }), /audio exceeded its byte limit/);
  assert.equal(consumed, 4, 'bytes consumed before a failed limit check remain charged');
  assert.equal(cancelled, true);
  assert.equal(released, true);
});

test('runtime: Kindroid missing or Untitled titles fall back to the scoped Kin name only', () => {
  const { chrome } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: 'https://kindroid.ai/v2/chat/synthetic', title: 'Untitled Conversation' },
    sendMessageHandler: () => Promise.resolve({})
  });
  const bundle = makeBundle(chrome, "currentState.platform = 'kindroid'; currentState.ai = 'Kindroid';");
  const kindroid = { metadata: { platform: 'kindroid', title: 'Untitled Conversation', companionName: 'Synthetic Kin' }, messages: [] };
  assert.equal(bundle.T.resolveConversationTitle(kindroid, { platform: 'kindroid', ai: 'Kindroid', threadName: '' }), 'Synthetic Kin');
  assert.equal(bundle.T.resolveConversationTitle({ metadata: { platform: 'kindroid', companionName: 'Synthetic Kin' }, messages: [] },
    { platform: 'kindroid', ai: 'Kindroid', threadName: '' }), 'Synthetic Kin');
  assert.equal(bundle.T.resolveConversationTitle({ metadata: { platform: 'kindroid', title: 'Named Thread', companionName: 'Synthetic Kin' }, messages: [] },
    { platform: 'kindroid', ai: 'Kindroid', threadName: '' }), 'Named Thread');
  assert.equal(bundle.T.resolveConversationTitle(kindroid, { platform: 'kindroid', ai: 'Kindroid', threadName: 'Custom Export Name' }), 'Custom Export Name');
  assert.equal(bundle.T.resolveConversationTitle({ metadata: { platform: 'claude', title: 'Untitled Conversation' }, messages: [] },
    { platform: 'claude', threadName: '' }), 'Untitled Conversation');
  assert.match(bundle.T.generateFilename({ metadata: { platform: 'claude' }, messages: [] }, 'markdown',
    { platform: 'claude', threadName: '' }), /^conversation_/);
  const overrides = { platform: 'kindroid', user: 'User', ai: 'Kindroid', threadName: '' };
  assert.match(bundle.T.formatConversation(kindroid, 'markdown', [], overrides), /^# Synthetic Kin\n/);
  assert.match(bundle.T.generateFilename(kindroid, 'markdown', overrides), /^Synthetic_Kin_/);
});

test('runtime: standalone Kindroid voice-call action honors selected Markdown format and strips recap identity', async () => {
  const sourceUrl = 'https://kindroid.ai/v2/chat/synthetic';
  const privateIdentity = 'v2-msg-synthetic-private-id';
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: sourceUrl, title: 'Untitled Conversation' },
    sendMessageHandler: (_tabId, msg) => msg.command === 'EXTRACT_VOICE_CALLS'
      ? Promise.resolve({
        platform: 'kindroid', contentType: 'voiceCalls',
        metadata: { platform: 'kindroid', companionName: 'Synthetic Kin', userName: 'Synthetic User',
          warnings: ['Only synthetic fixture coverage.'], coverage: { partial: true, complete: false } },
        voiceCalls: [{ role: 'system', isVoiceCall: true, recapIndex: 1, recapIdentity: privateIdentity,
          content: '[Voice Call]\nSynthetic User: First full call turn.\nSynthetic Kin: Repeated full answer.\nSynthetic Kin: Repeated full answer.',
          voiceCallTurns: [
            { role: 'user', speaker: 'Synthetic User', content: 'First full call turn.' },
            { role: 'assistant', speaker: 'Synthetic Kin', content: 'Repeated full answer.' },
            { role: 'assistant', speaker: 'Synthetic Kin', content: 'Repeated full answer.' }
          ] }]
      }) : Promise.resolve({})
  });
  const bundle = makeBundle(chrome,
    "currentState.platform = 'kindroid'; currentState.format = 'markdown'; currentState.ai = 'Synthetic Kin'; currentState.tabUrl = '" + sourceUrl + "';");
  await bundle.T.handleVoiceCallsExport();
  assert.equal(state.messages.filter(entry => entry.msg.command === 'EXTRACT_VOICE_CALLS').length, 1,
    JSON.stringify({ commands: state.messages.map(entry => entry.msg.command), statuses: bundle.statuses() }));
  assert.equal(state.messages.some(entry => entry.msg.command === 'EXTRACT_CONVERSATION'), false);
  const output = bundle.objects().at(-1)?.value;
  assert.ok(output);
  const markdown = await output.text();
  assert.match(markdown, /^# Synthetic Kin/m);
  assert.equal((markdown.match(/Repeated full answer\./g) || []).length, 2);
  assert.doesNotMatch(markdown, new RegExp(privateIdentity));
  assert.doesNotMatch(markdown, /Untitled Conversation/);
});

test('runtime: standalone Kindroid voice-call bulk ZIP keeps full repeated turns in all seven formats', async () => {
  const sourceUrl = 'https://kindroid.ai/v2/chat/synthetic';
  const fullResponse = {
    platform: 'kindroid', contentType: 'voiceCalls',
    metadata: { platform: 'kindroid', companionName: 'Synthetic Kin', userName: 'Synthetic User',
      warnings: ['Synthetic boundaries remain partial.'], coverage: { partial: true, complete: false } },
    voiceCalls: [{ role: 'system', isVoiceCall: true, recapIndex: 1, recapIdentity: 'v2-msg-private',
      content: '[Voice Call]\nSynthetic User: Full call question.\nSynthetic Kin: Repeated full answer.\nSynthetic Kin: Repeated full answer.\nSynthetic User: Full call follow-up.',
      voiceCallTurns: [
        { role: 'user', speaker: 'Synthetic User', content: 'Full call question.' },
        { role: 'assistant', speaker: 'Synthetic Kin', content: 'Repeated full answer.' },
        { role: 'assistant', speaker: 'Synthetic Kin', content: 'Repeated full answer.' },
        { role: 'user', speaker: 'Synthetic User', content: 'Full call follow-up.' }
      ] }]
  };
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: sourceUrl, title: 'Untitled Conversation' },
    sendMessageHandler: (_tabId, msg) => msg.command === 'EXTRACT_VOICE_CALLS'
      ? Promise.resolve(fullResponse) : Promise.resolve({})
  });
  const bundle = makeBundle(chrome,
    "currentState.platform = 'kindroid'; currentState.format = 'bulk'; currentState.ai = 'Synthetic Kin'; currentState.tabUrl = '" + sourceUrl + "';", RealJSZip);
  await bundle.T.handleVoiceCallsExport();
  assert.equal(state.messages.filter(entry => entry.msg.command === 'EXTRACT_VOICE_CALLS').length, 1);
  const zipBlob = bundle.objects().at(-1)?.value;
  assert.ok(zipBlob, 'standalone call bulk uses the standard ZIP path');
  const zip = await RealJSZip.loadAsync(await zipBlob.arrayBuffer());
  const entries = Object.keys(zip.files).filter(name => !zip.files[name].dir);
  const date = new Date().toISOString().split('T')[0];
  assert.ok(entries.includes(`Synthetic_Kin_${date}.md`), 'bulk member filenames use the Kin fallback title');
  const formatFiles = entries.filter(name => /\.(?:md|html|json|jsonl|txt|pdf)$|\.no_thinking\.jsonl$/.test(name));
  assert.equal(formatFiles.length, 7);
  const md = await zip.file(formatFiles.find(name => name.endsWith('.md'))).async('string');
  assert.equal((md.match(/Repeated full answer\./g) || []).length, 2);
  const html = await zip.file(formatFiles.find(name => name.endsWith('.html'))).async('string');
  assert.equal((html.match(/Repeated full answer\./g) || []).length, 2);
  const structured = JSON.parse(await zip.file(formatFiles.find(name => name.endsWith('.json'))).async('string'));
  assert.deepEqual(structured.messages.map(message => message.role), ['user', 'assistant', 'assistant', 'user']);
  const jsonl = (await zip.file(formatFiles.find(name => name.endsWith('.jsonl') && !name.endsWith('.no_thinking.jsonl'))).async('string'))
    .trim().split('\n').map(line => JSON.parse(line));
  assert.equal(jsonl.length, 1, 'one call transcript stays one JSONL example');
  assert.deepEqual(jsonl[0].messages.map(message => message.role), ['user', 'assistant', 'assistant', 'user']);
  assert.equal(jsonl[0].messages.filter(message => message.content === 'Repeated full answer.').length, 2);
  const cleanJsonl = (await zip.file(formatFiles.find(name => name.endsWith('.no_thinking.jsonl'))).async('string')).trim();
  assert.deepEqual(JSON.parse(cleanJsonl).messages.map(message => message.role), ['user', 'assistant', 'assistant', 'user']);
  const txt = await zip.file(formatFiles.find(name => name.endsWith('.txt'))).async('string');
  assert.equal((txt.match(/Repeated full answer\./g) || []).length, 2);
  const pdf = await zip.file(formatFiles.find(name => name.endsWith('.pdf'))).async('uint8array');
  assert.match(directPdfText(pdf), /Repeated full answer/);
  assert.equal((await PDFLib.PDFDocument.load(pdf)).getTitle(), 'Synthetic Kin', 'the bulk PDF title uses the same Kindroid fallback');
  assert.doesNotMatch(md, /v2-msg-private/);
});

test('runtime: normal Kindroid V2 bulk requests full calls and retains them in chronology without recap duplication', async () => {
  const sourceUrl = 'https://kindroid.ai/v2/chat/synthetic';
  const fullCall = {
    role: 'system', isVoiceCall: true, kind: 'voice-call',
    content: '[Voice Call]\nSynthetic User: Full call question.\nSynthetic Kin: Repeated full answer.\nSynthetic Kin: Repeated full answer.',
    voiceCallTurns: [
      { role: 'user', speaker: 'Synthetic User', content: 'Full call question.' },
      { role: 'assistant', speaker: 'Synthetic Kin', content: 'Repeated full answer.' },
      { role: 'assistant', speaker: 'Synthetic Kin', content: 'Repeated full answer.' }
    ]
  };
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: sourceUrl, title: 'Untitled Conversation' },
    sendMessageHandler: (_tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? Promise.resolve({
        data: { platform: 'kindroid', metadata: { platform: 'kindroid', title: 'Untitled Conversation',
          companionName: 'Synthetic Kin', captureRevision: 'kindroid-v2-dom-reader-v1',
          warnings: ['Synthetic recap boundary is unverified.'], coverage: { partial: true, complete: false } },
          messages: [
            { role: 'user', content: 'Synthetic preceding chat turn.' },
            fullCall,
            { role: 'assistant', content: 'Synthetic following chat turn.' }
          ] }
      }) : Promise.resolve({})
  });
  const bundle = makeBundle(chrome,
    "currentState.platform = 'kindroid'; currentState.format = 'bulk'; currentState.ai = 'Synthetic Kin'; currentState.tabUrl = '" + sourceUrl + "'; currentState.kindroidV2View = 'chat';", RealJSZip);
  await bundle.T.handleExport();
  const extraction = state.messages.find(entry => entry.msg.command === 'EXTRACT_CONVERSATION')?.msg;
  assert.equal(extraction?.includeVoiceCalls, true, 'normal V2 chat bulk asks the reader for full call transcripts');
  const zipBlob = bundle.objects().at(-1)?.value;
  assert.ok(zipBlob);
  const zip = await RealJSZip.loadAsync(await zipBlob.arrayBuffer());
  const entries = Object.keys(zip.files).filter(name => !zip.files[name].dir);
  const mdName = entries.find(name => name.endsWith('.md'));
  const md = await zip.file(mdName).async('string');
  assert.ok(md.indexOf('Synthetic preceding chat turn.') < md.indexOf('Full call question.'));
  assert.ok(md.indexOf('Full call question.') < md.indexOf('Synthetic following chat turn.'));
  assert.equal((md.match(/Synthetic preview response\./g) || []).length, 0);
  assert.equal((md.match(/Repeated full answer\./g) || []).length, 2);
  const json = JSON.parse(await zip.file(entries.find(name => name.endsWith('.json'))).async('string'));
  assert.deepEqual(json.messages.map(message => message.role), ['user', 'user', 'assistant', 'assistant', 'assistant']);
  const jsonlText = await zip.file(entries.find(name => name.endsWith('.jsonl') && !name.endsWith('.no_thinking.jsonl'))).async('string');
  assert.match(jsonlText, /Repeated full answer/);
  assert.doesNotMatch(jsonlText, /Synthetic preview response/);
});

test('runtime: normal Kindroid V2 call inclusion stays frozen if the popup view changes during PDF preparation', async () => {
  const sourceUrl = 'https://kindroid.ai/v2/chat/synthetic';
  let releasePreparation;
  let signalPreparationStarted;
  const preparationStarted = new Promise(resolve => { signalPreparationStarted = resolve; });
  const { chrome, state } = makeChromeStub({
    activeTab: { id: 5, windowId: 1, url: sourceUrl, title: 'Untitled Conversation' },
    sendMessageHandler: (_tabId, msg) => msg.command === 'EXTRACT_CONVERSATION'
      ? Promise.resolve({ data: { metadata: { platform: 'kindroid', companionName: 'Synthetic Kin',
        title: 'Untitled Conversation', warnings: [], coverage: { partial: true, complete: false } },
        messages: [{ role: 'user', content: 'Synthetic export body.' }] } }) : Promise.resolve({})
  });
  const bundle = makeBundle(chrome,
    "currentState.platform = 'kindroid'; currentState.format = 'pdf'; currentState.ai = 'Synthetic Kin'; currentState.tabUrl = '" + sourceUrl + "'; currentState.kindroidV2View = 'chat';");
  bundle.context.__signalPdfPreparationStarted = signalPreparationStarted;
  bundle.context.__pdfPreparationGate = new Promise(resolve => { releasePreparation = resolve; });
  evalInContext(bundle.context,
    'ensurePdfExportRuntime = async function () { globalThis.__signalPdfPreparationStarted(); await globalThis.__pdfPreparationGate; };');
  const run = bundle.T.handleExport();
  await preparationStarted;
  evalInContext(bundle.context, "currentState.kindroidV2View = 'videos';");
  releasePreparation();
  await run;
  const extract = state.messages.find(entry => entry.msg.command === 'EXTRACT_CONVERSATION')?.msg;
  assert.equal(extract?.includeVoiceCalls, true,
    'the export continues with the chat scope frozen before the awaited PDF runtime step');
  assert.equal(bundle.statuses().some(status => /Error:/.test(status.message)), false);
});
