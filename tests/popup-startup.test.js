'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadClassicBundle, evalInContext } = require('./helpers/load-classic.js');

function makePopupHarness({ activeUrl = 'https://claude.ai/chat/test', kindroidContext = null } = {}) {
  let runtimeMessageListener;
  const activeTab = { id: 1, url: activeUrl, title: 'Chat', windowId: 1 };
  let currentKindroidContext = kindroidContext;
  const events = [];
  const settingsWrites = [];
  const chrome = {
    runtime: {
      sendMessage(message) {
        events.push(`message:${message.command}`);
        return Promise.resolve({});
      },
      onMessage: { addListener(callback) { runtimeMessageListener = callback; } },
      getURL(resource) { return `chrome-extension://test/${resource}`; }
    },
    storage: {
      local: {
        get(keys, callback) {
          const result = {};
          if (callback) callback(result);
          return Promise.resolve(result);
        },
        set() { return Promise.resolve(); },
        remove() { return Promise.resolve(); }
      },
      sync: {
        get(keys, callback) {
          const result = {
            settings: { isPro: false, format: 'markdown', destination: 'download', savePreset: true },
            platformPresets: {
              claude: { format: 'html', destination: 'gdrive' },
              gemini: { format: 'bulk', destination: 'dropbox' }
            }
          };
          callback(result);
        },
        set(value, callback) {
          settingsWrites.push(JSON.parse(JSON.stringify(value)));
          if (callback) callback();
        }
      }
    },
    tabs: {
      query() { return Promise.resolve([activeTab]); },
      sendMessage(tabId, message) {
        if (message.command === 'GET_KINDROID_V2_CONTEXT') return Promise.resolve(currentKindroidContext);
        return Promise.resolve({});
      }
    }
  };
  chrome.__events = events;
  const bundle = loadClassicBundle([
    'export-themes.js', 'html-safe.js', 'export-core.js', 'platform-catalog.js', 'popup.js'
  ], { chrome });

  const makeControl = (name, value = '') => {
    const listeners = {};
    const label = { classList: { add() {}, remove() {}, toggle() {} } };
    return {
      name, value, listeners, disabled: false, checked: false, textContent: '',
      style: { display: '' }, dataset: {},
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(type, callback) {
        listeners[type] = callback;
        events.push(`control:${name}:${type}`);
      },
      closest() { return label; },
      focus() {}, click() {}
    };
  };
  const controls = {
    userName: makeControl('user-name'),
    aiName: makeControl('ai-name'),
    threadName: makeControl('thread-name'),
    savePreset: makeControl('save-preset'),
    themeToggle: makeControl('theme-toggle'),
    exportButton: makeControl('export-button'),
    exportSelfiesButton: makeControl('export-selfies-button'),
    exportVideosButton: makeControl('export-videos-button'),
    exportVoiceCallsButton: makeControl('export-voice-calls-button'),
    includeImagesLabel: makeControl('include-images-label'),
    diaryModeLabel: makeControl('diary-mode-label'),
    includeAudioLabel: makeControl('include-audio-label'),
    markdown: makeControl('markdown-radio', 'markdown'),
    json: makeControl('json-radio', 'json'),
    html: makeControl('html-radio', 'html')
  };
  bundle.sandbox.__startupControls = controls;

  evalInContext(bundle.context, `
    globalThis.__startupEvents = chrome.__events;
    elements.userNameInput = __startupControls.userName;
    elements.aiNameInput = __startupControls.aiName;
    elements.threadNameInput = __startupControls.threadName;
    elements.savePresetCheckbox = __startupControls.savePreset;
    elements.themeToggle = __startupControls.themeToggle;
    elements.exportButton = __startupControls.exportButton;
    elements.exportSelfiesButton = __startupControls.exportSelfiesButton;
    elements.exportVideosButton = __startupControls.exportVideosButton;
    elements.exportVoiceCallsButton = __startupControls.exportVoiceCallsButton;
    elements.includeImagesLabel = __startupControls.includeImagesLabel;
    elements.diaryModeLabel = __startupControls.diaryModeLabel;
    elements.includeAudioLabel = __startupControls.includeAudioLabel;
    elements.formatRadios = [__startupControls.markdown, __startupControls.json, __startupControls.html];
    initNotionState = async function () {};
    initGDriveState = async function () {};
    initDropboxState = async function () {};
  `);

  return {
    bundle, controls, events, settingsWrites, activeTab,
    setKindroidContext(value) { currentKindroidContext = value; },
    sendRuntimeMessage(message) { runtimeMessageListener?.(message, {}, () => {}); },
  };
}

test('connected providers only load remote pickers for the selected destination', () => {
  const { bundle } = makePopupHarness();
  const calls = [];
  bundle.sandbox.__pickerCalls = calls;
  evalInContext(bundle.context, `
    elements.notionPagePicker = { style: {} };
    elements.gdriveFolderPicker = { style: {} };
    elements.dropboxFolderPicker = { style: {} };
    loadNotionPages = () => __pickerCalls.push('notion');
    loadGDriveFolders = () => __pickerCalls.push('gdrive');
    loadDropboxFolders = () => __pickerCalls.push('dropbox');
    const connected = { accessToken: 'fixture' };
    function refreshPickers() {
      updateNotionUI(connected);
      updateGDriveUI(connected);
      updateDropboxUI(connected);
    }
    refreshPickers();
  `);
  assert.deepEqual(calls, []);
  for (const destination of ['notion', 'gdrive', 'dropbox']) {
    evalInContext(bundle.context, `currentState.destination = '${destination}'; refreshPickers();`);
    assert.deepEqual(calls.splice(0), [destination]);
  }
});

test('popup immediately enables saved HTML and Drive without a license request and saves current preset values', async () => {
  const { bundle, controls, events, settingsWrites } = makePopupHarness();
  await evalInContext(bundle.context, 'initPopup()');

  assert.equal(evalInContext(bundle.context, 'currentState.format'), 'html');
  assert.equal(evalInContext(bundle.context, 'currentState.destination'), 'gdrive');
  assert.equal(controls.exportButton.textContent, '📁 Save to Drive', 'the saved destination is available');
  assert.equal(controls.markdown.checked, false);
  assert.equal(controls.markdown.disabled, false, 'the free format stayed enabled');

  assert.ok(events.includes('control:export-button:click'));
  assert.ok(!events.includes('message:CHECK_PAID_STATUS'));
  assert.equal(controls.html.disabled, false);
  assert.equal(controls.json.disabled, false);

  // An unrelated settings save must keep the format/destination instead
  // of persisting downgraded or otherwise temporary UI values.
  controls.themeToggle.listeners.click();
  const saved = settingsWrites.at(-1);
  assert.equal(saved.settings.format, 'html');
  assert.equal(saved.settings.destination, 'gdrive');
  assert.equal(saved.platformPresets.claude.format, 'html');
  assert.equal(saved.platformPresets.claude.destination, 'gdrive');

  controls.userName.value = 'Alicia';
  controls.userName.listeners.input();

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(evalInContext(bundle.context, 'currentState.format'), 'html');
  assert.equal(evalInContext(bundle.context, 'currentState.destination'), 'gdrive');
  assert.equal(controls.userName.value, 'Alicia', 'startup does not overwrite active name input');
});

test('format changes preserve the saved cloud destination', async () => {
  const { bundle, controls } = makePopupHarness();
  await evalInContext(bundle.context, 'initPopup()');

  controls.markdown.listeners.change();
  assert.equal(evalInContext(bundle.context, 'currentState.format'), 'markdown');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(evalInContext(bundle.context, 'currentState.format'), 'markdown',
    'the changed format stays selected');
  assert.equal(evalInContext(bundle.context, 'currentState.destination'), 'gdrive',
    'the untouched saved destination remains selected');
  assert.equal(controls.html.disabled, false);
});

test('popup exposes Kindroid V2 voice export only in the chat or open transcript pane', async () => {
  const { bundle, controls } = makePopupHarness();
  await evalInContext(bundle.context, 'initPopup()');

  evalInContext(bundle.context, `
    currentState.platform = 'kindroid';
    currentState.tabUrl = 'https://kindroid.ai/v2/chat/synthetic-conversation';
    currentState.kindroidV2View = 'chat';
    updateUI();
  `);
  assert.equal(controls.exportVoiceCallsButton.style.display, 'block');
  assert.equal(controls.exportVoiceCallsButton.textContent, 'Export Voice Calls');

  evalInContext(bundle.context, `
    currentState.kindroidV2View = 'images';
    updateUI();
  `);
  assert.equal(controls.exportVoiceCallsButton.style.display, 'none');

  evalInContext(bundle.context, `
    currentState.kindroidV2View = 'transcript';
    updateUI();
  `);
  assert.equal(controls.exportVoiceCallsButton.style.display, 'block');
  assert.equal(controls.exportVoiceCallsButton.textContent, 'Export This Transcript');

  evalInContext(bundle.context, `
    currentState.tabUrl = 'https://kindroid.ai/chat/synthetic-conversation';
    updateUI();
  `);
  assert.equal(controls.exportVoiceCallsButton.style.display, 'block');
  assert.equal(controls.exportVoiceCallsButton.textContent, 'Export Voice Calls');
});

test('popup follows Kindroid gallery pane changes when the URL stays the same', async () => {
  const harness = makePopupHarness({
    activeUrl: 'https://kindroid.ai/v2/chat/synthetic-conversation',
    kindroidContext: { platform: 'kindroid', isV2: true, view: 'images', stateSignature: 'v2:images:fixture' }
  });
  await evalInContext(harness.bundle.context, 'initPopup()');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(harness.controls.exportSelfiesButton.style.display, 'block');
  assert.equal(harness.controls.exportSelfiesButton.textContent, '📸 Export Images');
  assert.equal(harness.controls.exportVideosButton.style.display, 'none');

  harness.setKindroidContext({ platform: 'kindroid', isV2: true, view: 'videos', stateSignature: 'v2:videos:fixture' });
  harness.sendRuntimeMessage({ command: 'KINDROID_V2_VIEW_CHANGED' });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(evalInContext(harness.bundle.context, 'currentState.tabUrl'), 'https://kindroid.ai/v2/chat/synthetic-conversation');
  assert.equal(evalInContext(harness.bundle.context, 'currentState.kindroidV2View'), 'videos');
  assert.equal(harness.controls.exportSelfiesButton.style.display, 'none');
  assert.equal(harness.controls.exportVideosButton.style.display, 'block');
  assert.equal(harness.controls.exportVideosButton.textContent, 'Export Videos');

  harness.setKindroidContext({ platform: 'kindroid', isV2: true, view: 'video-detail', stateSignature: 'v2:video-detail:fixture' });
  harness.sendRuntimeMessage({ command: 'KINDROID_V2_VIEW_CHANGED' });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(harness.controls.exportVideosButton.style.display, 'block');
  assert.equal(harness.controls.exportVideosButton.textContent, 'Export Current Video');
});

test('platform preset changes remain the active selections', async () => {
  const { bundle } = makePopupHarness();
  await evalInContext(bundle.context, 'initPopup()');

  evalInContext(bundle.context, `
    currentState.platform = 'gemini';
    applyPlatformPreset('gemini');
    updateUI();
    enforceFormatDestinationCompatibility();
  `);
  assert.equal(evalInContext(bundle.context, 'currentState.format'), 'bulk');
  assert.equal(evalInContext(bundle.context, 'currentState.destination'), 'dropbox');

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(evalInContext(bundle.context, 'currentState.format'), 'bulk');
  assert.equal(evalInContext(bundle.context, 'currentState.destination'), 'dropbox');
});

test('catalog and connector startup do not block the first usable popup or Settings click', async () => {
  const { bundle, controls, events } = makePopupHarness();
  let resolveCatalog;
  const catalogGate = new Promise((resolve) => { resolveCatalog = resolve; });
  const connectorResolvers = {};
  const connectorGates = Object.fromEntries(['notion', 'gdrive', 'dropbox'].map((name) => [
    name,
    new Promise((resolve) => { connectorResolvers[name] = resolve; })
  ]));
  const viewSettings = { style: { display: 'none' } };
  const viewExport = { style: { display: 'block' } };
  const settingsToggle = {
    listeners: {},
    addEventListener(type, callback) { this.listeners[type] = callback; events.push(`control:settings-toggle:${type}`); }
  };
  const catalogLine = { textContent: '' };

  bundle.sandbox.__catalogGate = catalogGate;
  bundle.sandbox.__connectorGates = connectorGates;
  bundle.sandbox.__startupEvents = events;
  bundle.sandbox.__settingsToggle = settingsToggle;
  bundle.sandbox.__viewSettings = viewSettings;
  bundle.sandbox.__viewExport = viewExport;
  bundle.sandbox.__catalogLine = catalogLine;
  evalInContext(bundle.context, `
    elements.settingsToggle = __settingsToggle;
    elements.viewSettings = __viewSettings;
    elements.viewExport = __viewExport;
    elements.platformCatalogLine = __catalogLine;
    loadPlatformCatalog = () => __catalogGate;
    initNotionState = async () => { __startupEvents.push('connector:notion:start'); await __connectorGates.notion; updateNotionUI(null); };
    initGDriveState = async () => { __startupEvents.push('connector:gdrive:start'); await __connectorGates.gdrive; updateGDriveUI(null); };
    initDropboxState = async () => { __startupEvents.push('connector:dropbox:start'); await __connectorGates.dropbox; updateDropboxUI(null); };
  `);

  const init = evalInContext(bundle.context, 'initPopup()');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(controls.exportButton.textContent, '📁 Save to Drive', 'core UI rendered while the catalog and connectors are pending');
  assert.ok(events.includes('control:export-button:click'), 'core event handlers are already installed');
  assert.ok(events.includes('control:settings-toggle:click'), 'Settings handler is installed before any connector resolves');
  assert.deepEqual(
    events.filter((event) => event.startsWith('connector:') && event.endsWith(':start')).sort(),
    ['connector:dropbox:start', 'connector:gdrive:start', 'connector:notion:start'],
    'independent connection reads start together'
  );
  assert.equal(viewSettings.style.display, 'none');
  settingsToggle.listeners.click();
  assert.equal(viewSettings.style.display, 'block', 'the first Settings click is handled immediately');
  assert.equal(viewExport.style.display, 'none');

  controls.userName.value = 'Alicia';
  controls.userName.listeners.input();
  evalInContext(bundle.context, `
    currentState.platform = 'gemini';
    currentState.tabUrl = 'https://gemini.google.com/app/newer-tab';
  `);
  const platformAtEdit = evalInContext(bundle.context, 'currentState.platform');
  resolveCatalog({ catalog: null, health: { healthy: false, reason: 'missing' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(catalogLine.textContent, /hidden|unavailable|catalog/i, 'late catalog state updates its own status region');
  assert.equal(controls.userName.value, 'Alicia', 'catalog completion does not overwrite edited controls');
  assert.equal(evalInContext(bundle.context, 'currentState.platform'), platformAtEdit,
    'catalog completion does not replace a newer tab detection');
  assert.equal(evalInContext(bundle.context, 'currentState.tabUrl'), 'https://gemini.google.com/app/newer-tab');

  Object.values(connectorResolvers).forEach((resolve) => resolve());
  await init;
  assert.equal(controls.userName.value, 'Alicia', 'late connector state leaves active edits intact');
});

test('fast active-tab detection keeps precedence over a delayed saved platform setting', async () => {
  const { bundle } = makePopupHarness();
  let resolveSettings;
  const settingsGate = new Promise((resolve) => { resolveSettings = resolve; });
  bundle.sandbox.__settingsGate = settingsGate;
  evalInContext(bundle.context, `
    loadSettings = () => __settingsGate;
    detectPlatform = async () => {
      currentState.platform = 'chatgpt';
      currentState.tabUrl = 'https://chatgpt.com/c/current';
    };
  `);

  const init = evalInContext(bundle.context, 'initPopup()');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(evalInContext(bundle.context, 'currentState.platform'), 'chatgpt',
    'the fast active-tab result is known while saved settings are pending');

  resolveSettings({
    settings: { platform: 'gemini', tabUrl: 'https://gemini.google.com/app/saved', theme: 'dark' },
    platformPresets: {
      chatgpt: { user: 'Current Tab' },
      gemini: { user: 'Saved Tab' }
    }
  });
  await init;

  assert.equal(evalInContext(bundle.context, 'currentState.platform'), 'chatgpt');
  assert.equal(evalInContext(bundle.context, 'currentState.tabUrl'), 'https://chatgpt.com/c/current');
  assert.equal(evalInContext(bundle.context, 'currentState.user'), 'Current Tab',
    'the active platform selects its preset after saved settings resolve');
});
