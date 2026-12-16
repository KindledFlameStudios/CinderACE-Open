'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadClassicBundle, evalInContext, REPO_ROOT } = require('./helpers/load-classic.js');

function event() { return { addListener() {} }; }

function makeChrome(localData, syncData) {
  return {
    runtime: {
      id: 'fixture-store-extension-id', lastError: null,
      sendMessage() { return Promise.resolve({}); },
      onMessage: event(), onConnect: event(),
      getURL(file) { return `chrome-extension://fixture/${file}`; }
    },
    storage: {
      local: {
        get(keys, callback) {
          const names = Array.isArray(keys) ? keys : [keys];
          const result = {};
          for (const key of names) if (Object.hasOwn(localData, key)) result[key] = localData[key];
          if (callback) queueMicrotask(() => callback(result));
          return Promise.resolve(result);
        },
        set(value, callback) { Object.assign(localData, value); callback?.(); return Promise.resolve(); },
        remove(keys, callback) {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete localData[key];
          callback?.(); return Promise.resolve();
        }
      },
      sync: {
        get(keys, callback) {
          const names = Array.isArray(keys) ? keys : [keys];
          const result = {};
          for (const key of names) if (Object.hasOwn(syncData, key)) result[key] = syncData[key];
          if (callback) queueMicrotask(() => callback(result));
          return Promise.resolve(result);
        },
        set(value, callback) { Object.assign(syncData, value); callback?.(); return Promise.resolve(); }
      }
    },
    sidePanel: {
      setPanelBehavior() { return Promise.resolve(); },
      close() { return Promise.resolve(); }, open() { return Promise.resolve(); }
    },
    action: { setPopup() {}, onClicked: event() },
    tabs: { onActivated: event(), onUpdated: event(), create() {}, get(_id, callback) { callback?.(null); } }
  };
}

test('updates preserve presets, side panel and connectors without reading old billing state', async () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'release-baseline.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
  const installId = 'source-contract-fixture-install-id';
  const local = {
    cinderaceInstallId: installId,
    kfs_session: { email: 'fixture@example.test', plan: 'lifetime', sessionToken: 'fixture-token' },
    notion_connection: { connected: true },
    gdrive_connection: { connected: true },
    dropbox_connection: { connected: true },
    sidePanelMode: true,
    pdfExportData: { pending: true }
  };
  const sync = {
    settings: { platform: 'claude', format: 'markdown', destination: 'download', user: 'Fixture User', ai: 'Fixture Kin', savePreset: true },
    platformPresets: { claude: { format: 'html', destination: 'download', user: 'Mira', ai: 'Kin', exportTheme: 'ember' } }
  };
  const beforeLocal = structuredClone(local);
  const beforeSync = structuredClone(sync);
  const chrome = makeChrome(local, sync);
  const backgroundSource = fs.readFileSync(path.join(REPO_ROOT, 'background.js'), 'utf8');
  const popupSource = fs.readFileSync(path.join(REPO_ROOT, 'popup.js'), 'utf8');

  const background = vm.createContext({
    chrome, URL, crypto: { randomUUID: () => 'unexpected-new-id' },
    importScripts() {}, console: { log() {}, warn() {}, error() {} },
    fetch: async () => { throw new Error('not used'); }
  });
  vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, 'background.js'), 'utf8'), background, { filename: 'background.js' });

  const popup = loadClassicBundle([
    'export-themes.js', 'html-safe.js', 'export-core.js', 'platform-catalog.js', 'popup.js'
  ], { chrome });
  const loadedSettings = await evalInContext(popup.context, 'loadSettings()');
  assert.deepEqual(JSON.parse(JSON.stringify(loadedSettings.settings)), beforeSync.settings);
  assert.deepEqual(JSON.parse(JSON.stringify(loadedSettings.platformPresets)), beforeSync.platformPresets);
  assert.deepEqual(local, beforeLocal, 'startup does not clear existing local records');
  assert.doesNotMatch(backgroundSource + popupSource, /kfs_session|cinderaceInstallId|CHECK_PAID_STATUS|OPEN_PAYMENT_PAGE/);
  assert.deepEqual(manifest.permissions, baseline.permissions);
  assert.deepEqual(manifest.host_permissions, baseline.host_permissions);
  assert.deepEqual(sync, beforeSync, 'loading current settings does not rewrite sync data');
});
