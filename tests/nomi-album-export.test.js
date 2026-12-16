'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const JSZip = require('../jszip.min.js');
const { loadClassicBundle, evalInContext, REPO_ROOT } = require('./helpers/load-classic.js');

const ALBUM_URL = 'https://beta.nomi.ai/nomis/123/photo-album';
const VALID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

class FixtureNode {
  constructor(tag, attrs = {}, backgroundImage = 'none') {
    this.tagName = String(tag).toUpperCase();
    this.attributes = { ...attrs };
    this.className = this.attributes.class || '';
    this.backgroundImage = backgroundImage;
    this.children = [];
    this.parentElement = null;
  }
  append(child) { child.parentElement = this; this.children.push(child); return child; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  matches(selector) {
    const selectors = selector.split(',').map(part => part.trim());
    return selectors.some(part => {
      if (part === 'main') return this.tagName === 'MAIN';
      const classPart = part.match(/^\[class\*="([^"]+)"\]$/);
      if (classPart) return this.className.includes(classPart[1]);
      const rolePart = part.match(/^\[role="([^"]+)"\]$/);
      if (rolePart) return this.getAttribute('role') === rolePart[1];
      return this.tagName === part.toUpperCase();
    });
  }
  querySelectorAll(selector) {
    if (selector.startsWith(':scope > ')) {
      const childSelector = selector.slice(':scope > '.length);
      return this.children.filter(child => child.matches(childSelector));
    }
    const out = [];
    const visit = node => node.children.forEach(child => {
      if (child.matches(selector)) out.push(child);
      visit(child);
    });
    visit(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function currentAlbumDocument({ missingPreviewIndex = -1, count = 5 } = {}) {
  const grid = new FixtureNode('div', { class: 'MediaAlbumPage_grid__fixture' });
  for (let index = 0; index < count; index++) {
    const card = new FixtureNode('button', {
      class: 'MediaItemCardButton_root__fixture',
      role: 'button',
      'aria-label': `Synthetic album photo ${index + 1}`
    });
    const wrapper = card.append(new FixtureNode('div', { class: 'MediaItemCardButton_selfieWrapper__fixture' }));
    const url = `https://cdn.nomi.ai/fixture/photo-${index}.webp`;
    const preview = wrapper.append(new FixtureNode('div', {
      class: 'MediaItemCardButton_selfie__fixture'
    }, index === missingPreviewIndex ? 'none' : `url("${url}")`));
    wrapper.append(new FixtureNode('div', { class: 'MediaItemCardButton_caption__fixture' }));
    card.append(new FixtureNode('div', { class: 'MediaItemCardButton_metadata__fixture' }));
    grid.append(card);
    if (index === missingPreviewIndex) preview.backgroundImage = 'none';
  }
  const main = new FixtureNode('main', { class: 'ChatSubPage_body__fixture' });
  main.append(grid);
  return { main, grid };
}

function legacyAlbumDocument() {
  const grid = new FixtureNode('div', { class: 'PhotoAlbumPage_grid__legacy' });
  const card = new FixtureNode('div', { role: 'button', 'aria-label': 'Legacy photo' });
  card.append(new FixtureNode('div', { class: 'eq46c0z2' }, 'url("https://cdn.nomi.ai/legacy/photo.webp")'));
  grid.append(card);
  return grid;
}

function loadNomi(albumDocument) {
  let listener;
  const document = {
    title: 'Synthetic Companion | Nomi.ai',
    querySelector(selector) {
      if (selector === 'main [class*="MediaAlbumPage_grid__"]') {
        return albumDocument.main?.querySelector('[class*="MediaAlbumPage_grid__"]') || null;
      }
      if (selector === '[class*="PhotoAlbumPage_grid__"]') {
        return albumDocument.legacy || null;
      }
      if (selector === 'img[alt^="Picture of"]' || selector === 'a[href*="/nomis/"]') return null;
      return null;
    },
    querySelectorAll() { return []; },
    getElementById() { return null; }
  };
  const context = vm.createContext({
    document,
    window: { location: { href: ALBUM_URL, pathname: '/nomis/123/photo-album' } },
    chrome: { runtime: { onMessage: { addListener(callback) { listener = callback; } } } },
    getComputedStyle(node) { return { backgroundImage: node.backgroundImage }; },
    URL,
    Date
  });
  vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, 'nomi-scraper.js'), 'utf8'), context,
    { filename: 'nomi-scraper.js' });
  return listener;
}

function publicRequest(listener, command) {
  return new Promise(resolve => {
    assert.equal(listener({ command }, {}, resolve), true);
  });
}

function fixturePngDataUrl() {
  // A neutral generated 1x1 PNG lets the real shared byte validator run.
  return 'data:image/png;base64,' + VALID_PNG_BASE64;
}

function loadPopupHarness(listener, { driftDuringFetch = false, emptyPhotos = false, allFetchErrors = false } = {}) {
  const tab = { id: 7, windowId: 1, url: ALBUM_URL, title: 'Synthetic album' };
  let liveTab = { ...tab };
  const calls = [];
  const statuses = [];
  const chrome = {
    tabs: {
      async query() { calls.push({ kind: 'query' }); return [tab]; },
      async get(tabId) { assert.equal(tabId, tab.id); return liveTab; },
      async sendMessage(tabId, message) {
        calls.push({ kind: message.command, tabId, message });
        if (message.command === 'EXTRACT_PHOTOS') {
          const response = await publicRequest(listener, 'EXTRACT_PHOTOS');
          if (emptyPhotos) response.data.photos = [];
          return response;
        }
        if (message.command === 'FETCH_IMAGES') {
          const records = message.records;
          if (driftDuringFetch) liveTab = { ...tab, url: 'https://beta.nomi.ai/nomis/456/chat' };
          // Deliberately reverse the bridge response order and include one
          // rejected occurrence. The caller must bind results by occurrenceId.
          return { images: records.slice().reverse().map(record => {
            if (allFetchErrors || record.index === 1 || !record.url) {
              return { ...record, error: record.url ? 'synthetic decode failure' : 'empty URL' };
            }
            return {
              ...record,
              type: 'image/png',
              sourceType: record.index === 4 ? 'image/webp' : 'image/jpeg',
              sourceSize: record.index === 4 ? 71 : undefined,
              size: 29,
              bytesConsumed: record.index === 4 ? 104 : 29,
              base64: fixturePngDataUrl()
            };
          }) };
        }
        return undefined;
      }
    }
  };
  const bundle = loadClassicBundle([
    'jszip.min.js', 'export-themes.js', 'media-fetch.js', 'pdf-export.js', 'html-safe.js',
    'export-core.js', 'platform-catalog.js', 'popup.js'
  ], { chrome, JSZip: JSZip, setTimeout, clearTimeout });
  evalInContext(bundle.context, `
    globalThis.__statusLog = [];
    const __showStatus = showStatus;
    showStatus = function (message, type) {
      globalThis.__statusLog.push({ message: String(message), type: type || 'info' });
      __showStatus(message, type);
    };
    elements.statusMessage = { textContent: '', className: '' };
    document.body.removeChild = function () {};
    elements.platformButtons = []; elements.formatRadios = [];
    elements.userNameInput = { value: '' }; elements.aiNameInput = { value: '' };
    elements.savePresetCheckbox = { checked: false };
    elements.includeImagesLabel = { style: {} }; elements.diaryModeLabel = { style: {} };
    elements.includeAudioLabel = { style: {} };
    elements.exportSelfiesButton = { style: {}, textContent: '' };
    elements.exportVideosButton = { style: {}, textContent: '' };
    elements.exportVoiceCallsButton = { style: {} };
    elements.exportThemeSelect = { style: {}, value: '' };
    elements.notionSection = null; elements.gdriveSection = null; elements.dropboxSection = null;
    elements.exportButton = { textContent: '' }; elements.themeToggle = { textContent: '' };
    globalThis.__urls = [];
    URL.createObjectURL = function (blob) {
      const url = 'blob:nomi-album-' + (globalThis.__urls.length + 1);
      globalThis.__urls.push({ url, blob }); return url;
    };
    URL.revokeObjectURL = function () {};
    currentState.platform = 'nomi'; currentState.tabUrl = ${JSON.stringify(ALBUM_URL)};
    currentState.ai = 'Synthetic Companion'; currentState.user = 'Synthetic User';
    currentState.format = 'markdown'; currentState.destination = 'download';
    globalThis.__T = { handleSelfiesExport, handleVideosExport, updateUI };
  `);
  return {
    context: bundle.context,
    T: bundle.sandbox.__T,
    calls,
    urls: () => evalInContext(bundle.context, 'globalThis.__urls'),
    statuses: () => evalInContext(bundle.context, 'globalThis.__statusLog'),
    tab
  };
}

test('EXTRACT_PHOTOS finds current semantic album grid and preserves one record per owned card', async () => {
  const fixture = currentAlbumDocument({ missingPreviewIndex: 3 });
  const result = await publicRequest(loadNomi(fixture), 'EXTRACT_PHOTOS');
  assert.equal(result.data.photos.length, 5);
  assert.deepEqual(Array.from(result.data.photos, photo => photo.index), [0, 1, 2, 3, 4]);
  assert.deepEqual(Array.from(result.data.photos, photo => photo.occurrenceId), [
    'nomi-album-0', 'nomi-album-1', 'nomi-album-2', 'nomi-album-3', 'nomi-album-4'
  ]);
  assert.equal(result.data.photos[3].url, '');
  assert.match(result.data.photos[3].captureError, /No image URL was exposed/);
  assert.equal(result.data.metadata.photosWithUrl, 4);
});

test('legacy photo-album grid selector and owned-card scan remain compatible without main', async () => {
  const result = await publicRequest(loadNomi({ legacy: legacyAlbumDocument() }), 'EXTRACT_PHOTOS');
  assert.equal(result.data.photos.length, 1);
  assert.equal(result.data.photos[0].url, 'https://cdn.nomi.ai/legacy/photo.webp');
  assert.equal(result.data.photos[0].index, 0);
});

test('Nomi photo caller binds tab, maps normalized image results by occurrence, and records skips in ZIP', async () => {
  const listener = loadNomi(currentAlbumDocument({ missingPreviewIndex: 3 }));
  const harness = loadPopupHarness(listener);
  await harness.T.handleSelfiesExport();

  const extraction = harness.calls.find(call => call.kind === 'EXTRACT_PHOTOS');
  const fetch = harness.calls.find(call => call.kind === 'FETCH_IMAGES');
  assert.ok(extraction && fetch);
  assert.equal(extraction.tabId, harness.tab.id);
  assert.equal(fetch.tabId, harness.tab.id);
  assert.equal(fetch.message.records.length, 5);
  assert.deepEqual(Array.from(fetch.message.records, record => record.occurrenceId), [
    'nomi-album-0', 'nomi-album-1', 'nomi-album-2', 'nomi-album-3', 'nomi-album-4'
  ]);
  assert.equal(fetch.message.maxConcurrency, 3);
  assert.equal(fetch.message.maxUrls, 60);

  const zipEntry = harness.urls()[0];
  assert.ok(zipEntry, 'a ZIP is delivered');
  const zip = await JSZip.loadAsync(await zipEntry.blob.arrayBuffer());
  const names = Object.keys(zip.files).sort();
  assert.deepEqual(names, [
    'gallery.md', 'images/', 'images/Synthetic Companion_photo_001.png',
    'images/Synthetic Companion_photo_003.png', 'images/Synthetic Companion_photo_005.png',
    'manifest.json'
  ]);
  const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
  assert.equal(manifest.totalImages, 3);
  assert.deepEqual(manifest.images.map(image => image.index), [1, 2, 3, 4, 5]);
  assert.deepEqual(manifest.images.map(image => image.occurrenceId), [
    'nomi-album-0', 'nomi-album-1', 'nomi-album-2', 'nomi-album-3', 'nomi-album-4'
  ]);
  assert.equal(manifest.images[0].filename, 'images/Synthetic Companion_photo_001.png');
  assert.equal(manifest.images[1].filename, null);
  assert.match(manifest.images[1].error, /synthetic decode failure/);
  assert.equal(manifest.images[3].filename, null);
  assert.match(manifest.images[3].error, /empty URL/);
  assert.equal(manifest.images[4].filename, 'images/Synthetic Companion_photo_005.png');
  const gallery = await zip.file('gallery.md').async('string');
  assert.match(gallery, /photo 1/);
  assert.match(gallery, /photo 3/);
  assert.match(gallery, /photo 5/);
  assert.doesNotMatch(gallery, /photo 2|photo 4/);
  assert.match(harness.statuses().at(-1).message, /2 item\(s\) were skipped; see manifest\.json/);
});

test('Nomi photo ZIP is not delivered after the frozen source tab changes during media fetch', async () => {
  const listener = loadNomi(currentAlbumDocument());
  const harness = loadPopupHarness(listener, { driftDuringFetch: true });
  await harness.T.handleSelfiesExport();
  assert.equal(harness.urls().length, 0);
  assert.match(harness.statuses().at(-1).message, /source page changed during export/i);
});

test('empty Nomi album reports no photos and produces no successful ZIP', async () => {
  const listener = loadNomi(currentAlbumDocument());
  const harness = loadPopupHarness(listener, { emptyPhotos: true });
  await harness.T.handleSelfiesExport();
  assert.equal(harness.calls.some(call => call.kind === 'FETCH_IMAGES'), false);
  assert.equal(harness.urls().length, 0);
  assert.match(harness.statuses().at(-1).message, /No photos found/);
});

test('Nomi photo export reports failure and creates no ZIP when every occurrence fails', async () => {
  const listener = loadNomi(currentAlbumDocument());
  const harness = loadPopupHarness(listener, { allFetchErrors: true });
  await harness.T.handleSelfiesExport();
  assert.equal(harness.urls().length, 0);
  assert.match(harness.statuses().at(-1).message, /No photo files could be added/);
  assert.match(harness.statuses().at(-1).message, /5 occurrence\(s\) failed or were skipped/);
  assert.equal(harness.statuses().at(-1).type, 'error');
});

test('Nomi album no longer advertises video export; legacy request returns unsupported promptly', async () => {
  const listener = loadNomi(currentAlbumDocument());
  const response = await publicRequest(listener, 'EXTRACT_VIDEOS');
  assert.match(response.data.error, /Nomi video export is not currently supported/);
  const harness = loadPopupHarness(listener);
  harness.T.updateUI();
  const videoButton = evalInContext(harness.context, 'elements.exportVideosButton');
  assert.equal(videoButton.style.display, 'none');
  await harness.T.handleVideosExport();
  assert.match(harness.statuses().at(-1).message, /Nomi video export is not currently supported/);
  assert.equal(harness.calls.filter(call => call.kind === 'EXTRACT_VIDEOS').length, 0);
  evalInContext(harness.context, `currentState.platform = 'kindroid'; currentState.tabUrl = 'https://kindroid.ai/selfies';`);
  harness.T.updateUI();
  assert.equal(videoButton.style.display, 'block', 'Kindroid video control remains available');
});
