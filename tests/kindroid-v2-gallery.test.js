'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const JSZip = require('../jszip.min.js');
const PDFLib = require('../pdf-lib.min.js');
const { loadClassicBundle, evalInContext, REPO_ROOT } = require('./helpers/load-classic.js');
const VALID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

class Element {
  constructor(tag, classes = [], attributes = {}, text = '') {
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.className = classes.join(' ');
    this.classList = {
      contains: token => classes.includes(token),
      some: callback => classes.some(callback),
      [Symbol.iterator]: function* () { yield* classes; }
    };
    this.attributes = { ...attributes };
    this.children = [];
    this.parentElement = null;
    this._text = String(text);
    this.alt = attributes.alt || '';
    this.src = attributes.src || '';
    this.currentSrc = attributes.src || '';
    this.naturalWidth = attributes.width || 0;
    this.naturalHeight = attributes.height || 0;
    this.width = attributes.width || 0;
    this.height = attributes.height || 0;
    this.hidden = false;
    this.inert = false;
    this.clientHeight = 0;
    this.scrollHeight = 0;
    this.scrollTop = 0;
    this.style = {};
  }
  append(child) { child.parentElement = this; this.children.push(child); return child; }
  get childNodes() { return [...(this._text ? [{ nodeType: 3, textContent: this._text }] : []), ...this.children]; }
  get textContent() { return this._text + this.children.map(child => String(child.textContent || '')).join(''); }
  set textContent(value) { this._text = String(value); this.children = []; }
  get innerText() { return this.textContent; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
  getBoundingClientRect() { return { top: 10, left: 10, right: 610, bottom: 38, width: 600, height: 28 }; }
  getClientRects() { return [this.getBoundingClientRect()]; }
  contains(node) { return node === this || this.children.some(child => child.contains?.(node)); }
  matches(selector) {
    if (selector.includes(',')) return selector.split(',').some(part => this.matches(part.trim()));
    if (selector === '*') return true;
    if (selector === '[class]') return Boolean(this.className);
    const classPart = selector.match(/^\[class\*="([^"]+)"\]$/);
    if (classPart) return this.className.includes(classPart[1]);
    const attrPart = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    if (attrPart) return this.hasAttribute(attrPart[1]) && (attrPart[2] === undefined || this.getAttribute(attrPart[1]) === attrPart[2]);
    const compound = selector.match(/^([a-z]+)\[([^\]]+)\]$/i);
    if (compound) return this.tagName === compound[1].toUpperCase() && this.matches('[' + compound[2] + ']');
    return this.tagName === selector.toUpperCase();
  }
  querySelectorAll(selector) {
    const found = [];
    const visit = node => node.children.forEach(child => {
      if (child.matches(selector)) found.push(child);
      visit(child);
    });
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  cloneNode(deep = false) {
    const clone = new Element(this.tagName, [...this.classList], this.attributes, this._text);
    if (deep) this.children.forEach(child => clone.append(child.cloneNode(true)));
    return clone;
  }
  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.children;
    const index = siblings.indexOf(this);
    if (index >= 0) siblings.splice(index, 1);
    this.parentElement = null;
  }
}

function token(base) { return `${base}__galleryfixture`; }

function makeGallery({ selected = 'images', selectedCount = 1, extraRoot = false, selectedAttribute = 'aria-selected' } = {}) {
  const main = new Element('div', [token('chat-shell_main')], { role: 'main' });
  main.append(new Element('img', ['avatar'], { src: 'https://storage.kindroid.ai/avatar.jpg' }));
  main.append(new Element('video', ['avatar-video'], { src: 'https://storage.kindroid.ai/avatar.mp4' }));
  const root = new Element('aside', [token('gallery-sheet-v2_page-root')]);
  const content = root.append(new Element('div', [token('gallery-sheet-v2_content')]));
  const tabs = content.append(new Element('div', [token('gallery-sheet-v2_category-tabs')]));
  const imageButton = tabs.append(new Element('button', [token('gallery-sheet-v2_category-tab')], { role: 'tab', [selectedAttribute]: selected === 'images' ? 'true' : 'false' }, 'Images'));
  const videoButton = tabs.append(new Element('button', [token('gallery-sheet-v2_category-tab')], { role: 'tab', [selectedAttribute]: selected === 'videos' ? 'true' : 'false' }, 'Videos'));
  if (selectedCount > 1) imageButton.setAttribute(selectedAttribute, 'true');
  const scroll = content.append(new Element('div', [token('gallery-sheet-v2_scroll-region')]));
  const gridWrap = scroll.append(new Element('div', [token('gallery-sheet-v2_grid-wrap')]));
  const grid = gridWrap.append(new Element('div', [token('gallery-sheet-v2_cards-grid')]));
  for (let index = 0; index < 11; index++) {
    const card = grid.append(new Element('div', [token('gallery-sheet-v2_card')]));
    card.append(new Element('img', [token('staggered-image_image')], {
      src: `https://storage.kindroid.ai/images/1700000000${String(index).padStart(3, '0')}_fixture_${index}.jpg`,
      alt: `Synthetic gallery prompt ${index}`, width: '32', height: '32'
    }));
  }
  const secondRoot = extraRoot ? new Element('aside', [token('gallery-sheet-v2_page-root')]) : null;
  const document = {
    title: 'Kindroid synthetic gallery',
    querySelectorAll(selector) {
      const roots = [main, root, ...(secondRoot ? [secondRoot] : [])];
      const all = roots.flatMap(node => [node, ...node.querySelectorAll('*')]);
      if (selector === '[role="main"]') return [main];
      return all.filter(node => node.matches(selector));
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  };
  return { document, main, root, tabs, grid, imageButton, videoButton };
}

function makeVideoGallery({ openDetail = false } = {}) {
  const main = new Element('div', [token('chat-shell_main')], { role: 'main' });
  main.append(new Element('video', ['avatar-video'], { src: 'https://storage.kindroid.ai/avatar.mp4' }));
  const root = new Element('aside', [token('gallery-sheet-v2_page-root')]);
  const content = root.append(new Element('div', [token('gallery-sheet-v2_content')]));
  const tabs = content.append(new Element('div', [token('gallery-sheet-v2_category-tabs')]));
  tabs.append(new Element('button', [token('gallery-sheet-v2_category-tab')], { role: 'tab', 'aria-checked': 'false' }, 'Images'));
  tabs.append(new Element('button', [token('gallery-sheet-v2_category-tab')], { role: 'tab', 'aria-checked': 'true' }, 'Videos'));
  const grid = content.append(new Element('div', [token('gallery-sheet-v2_cards-grid')]));
  const detail = root.append(new Element('section', [token('gallery-detail-sheet-v2_root')]));
  detail.hidden = !openDetail;
  const video = detail.append(new Element('video', [token('gallery-detail-sheet-v2_image')], {
    src: 'https://storage.kindroid.ai/video/one.mp4', poster: 'https://storage.kindroid.ai/poster/one.png'
  }));
  video.currentSrc = video.getAttribute('src');
  video.duration = 14;
  video.videoWidth = 640;
  video.videoHeight = 640;
  const back = detail.append(new Element('button', [token('gallery-detail-sheet-v2_page-back-btn')], {}, 'Back'));
  back.click = () => { detail.hidden = true; };
  const cards = ['one', 'two'].map(name => {
    const card = grid.append(new Element('button', [token('gallery-sheet-v2_card')], { type: 'button' }, name));
    card.click = () => {
      video.setAttribute('src', `https://storage.kindroid.ai/video/${name}.mp4`);
      video.currentSrc = video.getAttribute('src');
      video.setAttribute('poster', `https://storage.kindroid.ai/poster/${name}.png`);
      detail.hidden = false;
    };
    return card;
  });
  const document = {
    title: 'Synthetic V2 Videos',
    querySelectorAll(selector) {
      const roots = [main, root];
      return roots.flatMap(node => [node, ...node.querySelectorAll(selector)]).filter(node => node.matches(selector));
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  };
  return { document, main, root, detail, video, back, cards };
}

function loadListener(gallery) {
  let listener;
  const context = vm.createContext({
    document: gallery.document,
    window: {
      location: { href: 'https://kindroid.ai/v2/chat/synthetic-conversation', pathname: '/v2/chat/synthetic-conversation' },
      getComputedStyle() { return { display: 'block', visibility: 'visible', opacity: '1', overflowY: 'visible' }; }
    },
    chrome: { runtime: { onMessage: { addListener(callback) { listener = callback; } } } },
    URL,
    Date,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, 'kindroid-scraper.js'), 'utf8'), context, { filename: 'kindroid-scraper.js' });
  return listener;
}

function call(listener, request) {
  return new Promise(resolve => {
    let response;
    const async = listener(request, {}, value => { response = value; resolve(value?.data || value); });
    if (async === false) resolve(response?.data || response);
  });
}

function loadGalleryPopup(listener, gallery, { changeViewDuringFetch = false, fetcher = null, aiName = 'Synthetic Companion' } = {}) {
  const tab = { id: 17, windowId: 1, url: 'https://kindroid.ai/v2/chat/synthetic-conversation', title: 'Synthetic gallery' };
  const calls = [];
  const statusLog = [];
  const chrome = {
    tabs: {
      async query() { return [tab]; },
      async get(tabId) { assert.equal(tabId, tab.id); return tab; },
      async sendMessage(tabId, message) {
        assert.equal(tabId, tab.id);
        calls.push(message);
        if (message.command === 'FETCH_IMAGES') {
          if (changeViewDuringFetch) {
            gallery.imageButton.setAttribute('aria-selected', 'false');
            gallery.videoButton.setAttribute('aria-selected', 'true');
          }
          return { images: message.records.slice().reverse().map(record => ({
            ...record, type: 'image/png', size: 68, base64: `data:image/png;base64,${VALID_PNG_BASE64}`
          })) };
        }
        return await call(listener, message);
      }
    }
  };
  class FixtureFileReader {
    readAsDataURL(blob) {
      blob.arrayBuffer().then(buffer => {
        this.result = `data:${blob.type || 'application/octet-stream'};base64,${Buffer.from(buffer).toString('base64')}`;
        this.onloadend?.();
      });
    }
  }
  const bundle = loadClassicBundle([
    'jszip.min.js', 'export-themes.js', 'media-fetch.js', 'pdf-export.js', 'html-safe.js',
    'export-core.js', 'platform-catalog.js', 'popup.js'
  ], { chrome, JSZip, PDFLib, setTimeout, clearTimeout,
    ...(fetcher ? { fetch: fetcher, FileReader: FixtureFileReader } : {}) });
  evalInContext(bundle.context, `
    globalThis.__statusLog = [];
    const __showStatus = showStatus;
    showStatus = function (message, type) { globalThis.__statusLog.push({ message: String(message), type: type || 'info' }); __showStatus(message, type); };
    elements.statusMessage = { textContent: '', className: '' };
    elements.platformButtons = []; elements.formatRadios = [];
    elements.userNameInput = { value: '' }; elements.aiNameInput = { value: '' };
    elements.savePresetCheckbox = { checked: false };
    elements.includeImagesLabel = { style: {} }; elements.diaryModeLabel = { style: {} }; elements.includeAudioLabel = { style: {} };
    elements.exportSelfiesButton = { style: {}, textContent: '' }; elements.exportVideosButton = { style: {}, textContent: '' };
    elements.exportVoiceCallsButton = { style: {} }; elements.exportThemeSelect = { style: {}, value: '' };
    elements.notionSection = null; elements.gdriveSection = null; elements.dropboxSection = null;
    elements.exportButton = { textContent: '' }; elements.themeToggle = { textContent: '' };
    document.body.removeChild = function () {};
    globalThis.__anchors = [];
    document.body.appendChild = function (node) { globalThis.__anchors.push(node); };
    globalThis.__urls = [];
    globalThis.__clickedAnchor = null;
    document.createElement = function (tag) { return tag === 'a' ? { style: {}, click() { globalThis.__clickedAnchor = this; } } : { style: {} }; };
    URL.createObjectURL = function (blob) { const url = 'blob:kindroid-gallery-' + (globalThis.__urls.length + 1); globalThis.__urls.push({ url, blob }); return url; };
    URL.revokeObjectURL = function () {};
    currentState.platform = 'kindroid'; currentState.tabUrl = ${JSON.stringify(tab.url)};
    currentState.ai = ${JSON.stringify(aiName)}; currentState.user = 'Synthetic User';
    currentState.format = 'markdown'; currentState.destination = 'download';
    globalThis.__T = { handleSelfiesExport, handleVoiceCallsExport, handleVideosExport };
  `);
  return {
    context: bundle.context, T: bundle.sandbox.__T, calls, tab,
    statuses: () => evalInContext(bundle.context, 'globalThis.__statusLog'),
    anchors: () => bundle.sandbox.__anchors,
    urls: () => evalInContext(bundle.context, 'globalThis.__urls'),
    clickedAnchor: () => evalInContext(bundle.context, 'globalThis.__clickedAnchor')
  };
}

test('V2 photo extraction uses the selected owned Images gallery and excludes chat avatars/videos', async () => {
  const gallery = makeGallery({ selected: 'images' });
  const listener = loadListener(gallery);
  const context = await call(listener, { command: 'GET_KINDROID_V2_CONTEXT' });
  assert.equal(context.view, 'images');
  assert.equal(context.galleryRootCount, 1);
  assert.equal(context.visibleCardCount, 11);
  assert.match(context.stateSignature, /^v2:images:/);

  const result = await call(listener, { command: 'EXTRACT_SELFIES' });
  assert.equal(result.contentType, 'selfies');
  assert.equal(result.selfies.length, 11);
  assert.deepEqual(Array.from(result.selfies, item => item.occurrenceId), Array.from({ length: 11 }, (_, index) => `kindroid-v2-photo-${index + 1}`));
  assert.ok(result.selfies.every(item => item.type === 'photo' && item.url.startsWith('https://storage.kindroid.ai/images/')));
  assert.ok(result.selfies.every(item => item.prompt.startsWith('Synthetic gallery prompt')));
  assert.equal(result.metadata.galleryCoverage.complete, false);
  assert.equal(result.metadata.galleryCoverage.oldestVerified, false);
});

test('V2 photo extraction refuses a selected Videos category rather than exporting poster thumbnails as photos', async () => {
  const listener = loadListener(makeGallery({ selected: 'videos' }));
  const context = await call(listener, { command: 'GET_KINDROID_V2_CONTEXT' });
  assert.equal(context.view, 'videos');
  const result = await call(listener, { command: 'EXTRACT_SELFIES' });
  assert.match(result.error, /Select the Images category/);
});

test('V2 Videos extraction opens only owned cards and captures current playable sources, not avatar videos', async () => {
  const gallery = makeVideoGallery();
  const listener = loadListener(gallery);
  assert.equal((await call(listener, { command: 'GET_KINDROID_V2_CONTEXT' })).view, 'videos');

  const result = await call(listener, { command: 'EXTRACT_VIDEOS' });

  assert.equal(result.contentType, 'videos');
  assert.equal(result.metadata.scope, 'loaded-video-cards');
  assert.equal(result.videos.length, 2);
  assert.deepEqual(Array.from(result.videos, video => video.url), [
    'https://storage.kindroid.ai/video/one.mp4', 'https://storage.kindroid.ai/video/two.mp4'
  ]);
  assert.deepEqual(Array.from(result.videos, video => video.poster), [
    'https://storage.kindroid.ai/poster/one.png', 'https://storage.kindroid.ai/poster/two.png'
  ]);
  assert.ok(result.videos.every(video => video.occurrenceId && video.width === 640 && video.height === 640));
  assert.equal(gallery.detail.hidden, true, 'each export-opened detail view returns to the owned Videos grid');
  assert.equal((await call(listener, { command: 'GET_KINDROID_V2_CONTEXT' })).view, 'videos');
  assert.equal(result.metadata.galleryCoverage.complete, false);
});

test('V2 currently-open video mode captures one visible player and leaves the user viewer open', async () => {
  const gallery = makeVideoGallery({ openDetail: true });
  const listener = loadListener(gallery);
  const context = await call(listener, { command: 'GET_KINDROID_V2_CONTEXT' });
  assert.equal(context.view, 'video-detail');
  const result = await call(listener, { command: 'EXTRACT_VIDEOS' });

  assert.equal(result.metadata.scope, 'currently-open-video-only');
  assert.equal(result.videos.length, 1);
  assert.equal(result.videos[0].url, 'https://storage.kindroid.ai/video/one.mp4');
  assert.equal(gallery.detail.hidden, false, 'a user-opened video viewer is not closed by export');
  assert.ok(result.metadata.warnings.some(warning => /other gallery videos were not opened/.test(warning)));
});

test('V2 Videos batch leaves a user-intervened detail viewer open without reading it', async () => {
  const gallery = makeVideoGallery();
  const listeners = {};
  const removed = new Set();
  gallery.document.addEventListener = (type, listener) => { listeners[type] = listener; };
  gallery.document.removeEventListener = (type, listener) => { if (listeners[type] === listener) removed.add(type); };
  let backClicks = 0;
  gallery.back.click = () => { backClicks++; gallery.detail.hidden = true; };
  gallery.cards[0].click = () => {
    gallery.detail.hidden = false;
    setTimeout(() => listeners.pointerdown?.({ isTrusted: true }), 25);
  };
  const listener = loadListener(gallery);
  const popup = loadGalleryPopup(listener, gallery);
  await popup.T.handleVideosExport();

  assert.equal(popup.urls().length, 0);
  assert.equal(popup.clickedAnchor(), null);
  assert.equal(popup.statuses().at(-1).type, 'error');
  assert.match(popup.statuses().at(-1).message, /stopped after page interaction/);
  assert.equal(gallery.detail.hidden, false, 'the user-affected viewer is left visible');
  assert.equal(backClicks, 0, 'the exporter does not close an ambiguously owned viewer');
  assert.deepEqual(Array.from(removed).sort(), ['keydown', 'pointerdown', 'touchstart', 'wheel']);
});

test('V2 Videos popup exports owned MP4s and PNG posters with occurrence metadata', async () => {
  const gallery = makeVideoGallery();
  const listener = loadListener(gallery);
  const fetcher = async url => {
    const isPoster = String(url).includes('/poster/');
    await new Promise(resolve => setTimeout(resolve, 120));
    return new Response(new Blob([isPoster ? 'synthetic png bytes' : 'synthetic mp4 bytes'], {
      type: isPoster ? 'image/png' : 'video/mp4'
    }), { status: 200 });
  };
  const popup = loadGalleryPopup(listener, gallery, { fetcher, aiName: '' });
  setTimeout(() => evalInContext(popup.context, "currentState.ai = 'Mutable Later Name'"), 150);
  await popup.T.handleVideosExport();

  assert.ok(popup.calls.some(message => message.command === 'EXTRACT_VIDEOS'));
  assert.equal(popup.urls().length, 1);
  assert.match(popup.clickedAnchor().download, /^Kindroid_videos_\d{4}-\d{2}-\d{2}\.zip$/);
  const zip = await JSZip.loadAsync(await popup.urls()[0].blob.arrayBuffer());
  const files = Object.keys(zip.files).filter(name => !name.endsWith('/')).sort();
  assert.equal(files.filter(name => name.startsWith('videos/')).length, 2);
  assert.equal(files.filter(name => name.startsWith('thumbnails/')).length, 2);
  assert.ok(files.some(name => name.endsWith('_thumb.png')));
  const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
  assert.equal(manifest.scope, 'loaded-video-cards');
  assert.equal(manifest.totalVideos, 2);
  assert.equal(manifest.videos.length, 2);
  assert.deepEqual(manifest.videos.map(video => video.occurrenceId), [
    'kindroid-v2-video-1', 'kindroid-v2-video-2'
  ]);
  assert.match(manifest.warnings.join(' '), /gallery completion could not be verified/);
  assert.equal(popup.statuses().at(-1).type, 'info');
});

test('V2 Videos caller suppresses a ZIP when every playable source fetch fails', async () => {
  const gallery = makeVideoGallery();
  const listener = loadListener(gallery);
  const fetcher = async url => String(url).includes('/poster/')
    ? new Response(new Blob(['synthetic poster'], { type: 'image/png' }), { status: 200 })
    : new Response('synthetic unavailable', { status: 503 });
  const popup = loadGalleryPopup(listener, gallery, { fetcher });
  await popup.T.handleVideosExport();

  assert.equal(popup.urls().length, 0);
  assert.equal(popup.clickedAnchor(), null);
  assert.equal(popup.statuses().at(-1).type, 'error');
  assert.match(popup.statuses().at(-1).message, /no ZIP was created/);
});

test('V2 current-video caller rejects detail-source drift during fetch', async () => {
  const gallery = makeVideoGallery({ openDetail: true });
  const listener = loadListener(gallery);
  let changed = false;
  const fetcher = async url => {
    if (!changed && String(url).includes('/video/')) {
      changed = true;
      gallery.video.setAttribute('src', 'https://storage.kindroid.ai/video/changed.mp4');
      gallery.video.currentSrc = gallery.video.getAttribute('src');
    }
    return new Response(new Blob(['synthetic video'], { type: 'video/mp4' }), { status: 200 });
  };
  const popup = loadGalleryPopup(listener, gallery, { fetcher });
  await popup.T.handleVideosExport();

  assert.equal(popup.urls().length, 0);
  assert.equal(popup.clickedAnchor(), null);
  assert.match(popup.statuses().at(-1).message, /source page changed during export/i);
});

test('V2 gallery recognizes accessible aria-checked category state', async () => {
  const listener = loadListener(makeGallery({ selected: 'images', selectedAttribute: 'aria-checked' }));
  const context = await call(listener, { command: 'GET_KINDROID_V2_CONTEXT' });
  assert.equal(context.view, 'images');
  assert.ok(context.stateSignature.includes('gallery-root:'));
});

test('V2 gallery selection fails closed when multiple tabs are marked selected or gallery ownership is ambiguous', async () => {
  const ambiguousTabs = loadListener(makeGallery({ selected: 'videos', selectedCount: 2 }));
  assert.equal((await call(ambiguousTabs, { command: 'GET_KINDROID_V2_CONTEXT' })).view, 'unknown');
  assert.match((await call(ambiguousTabs, { command: 'EXTRACT_SELFIES' })).error, /Select the Images category/);

  const duplicateRoots = loadListener(makeGallery({ selected: 'images', extraRoot: true }));
  assert.equal((await call(duplicateRoots, { command: 'GET_KINDROID_V2_CONTEXT' })).view, 'unknown');
  assert.equal((await call(duplicateRoots, { command: 'EXTRACT_SELFIES' })).error, 'Select the Images category in the visible Kindroid gallery before exporting photos.');
});

test('V2 Images gallery public popup path downloads only owned photo cards into the ZIP', async () => {
  const gallery = makeGallery({ selected: 'images' });
  const listener = loadListener(gallery);
  const popup = loadGalleryPopup(listener, gallery);
  await popup.T.handleSelfiesExport();

  const commands = popup.calls.map(message => message.command);
  assert.ok(commands.includes('GET_KINDROID_V2_CONTEXT'));
  assert.ok(commands.includes('EXTRACT_SELFIES'));
  assert.ok(commands.includes('FETCH_IMAGES'));
  const fetchCall = popup.calls.find(message => message.command === 'FETCH_IMAGES');
  assert.equal(fetchCall.records.length, 11);
  assert.ok(fetchCall.records.every(record => record.url.startsWith('https://storage.kindroid.ai/images/')));
  assert.deepEqual(Array.from(fetchCall.records, record => record.occurrenceId),
    Array.from({ length: 11 }, (_, index) => `kindroid-v2-photo-${index + 1}`));

  const download = popup.clickedAnchor();
  assert.ok(download);
  assert.match(download.download, /^Synthetic Companion_images_.*\.zip$/);
  const zip = await JSZip.loadAsync(await popup.urls()[0].blob.arrayBuffer());
  const names = Object.keys(zip.files).filter(name => !name.endsWith('/')).sort();
  assert.equal(names.filter(name => /^images\//.test(name)).length, 11);
  const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
  assert.equal(manifest.platform, 'kindroid');
  assert.equal(manifest.totalImages, 11);
  assert.deepEqual(manifest.images.map(image => image.occurrenceId), Array.from(fetchCall.records, record => record.occurrenceId));
  assert.match(await zip.file('gallery.md').async('string'), /Images Gallery/);
  assert.match(popup.statuses().at(-1).message, /Downloaded 11 image\(s\)/);
});

test('V2 Images ZIP is not delivered if the user switches to Videos during media fetch', async () => {
  const gallery = makeGallery({ selected: 'images' });
  const listener = loadListener(gallery);
  const popup = loadGalleryPopup(listener, gallery, { changeViewDuringFetch: true });
  await popup.T.handleSelfiesExport();
  assert.equal(popup.urls().length, 0);
  assert.equal(popup.clickedAnchor(), null);
  assert.match(popup.statuses().at(-1).message, /source page changed during export/i);
});

test('V2 open-transcript popup export labels its scope and keeps partial coverage warnings', async () => {
  const sheet = new Element('aside', [token('call-transcript-sheet-v2_content')]);
  const list = sheet.append(new Element('div', [token('call-transcript-sheet-v2_list')]));
  const row = list.append(new Element('article', [
    token('chat-bubble-v2_row'), token('chat-bubble-v2_align-self')
  ], { 'data-chat-message': 'true' }));
  const surface = row.append(new Element('div', [], { 'data-chat-message-surface': '' }));
  surface.append(new Element('p', [token('chat-bubble-v2_bubble-text')], {}, 'Synthetic full transcript user line.'));
  const assistantRow = list.append(new Element('article', [
    token('chat-bubble-v2_row'), token('chat-bubble-v2_align-other')
  ], { 'data-chat-message': 'true' }));
  const assistantSurface = assistantRow.append(new Element('div', [], { 'data-chat-message-surface': '' }));
  assistantSurface.append(new Element('p', [token('chat-bubble-v2_bubble-text')], {}, 'Synthetic full transcript assistant line.'));
  const main = new Element('div', [token('chat-shell_main')], { role: 'main' });
  const scroller = main.append(new Element('section', [token('v2-chat-screen_scroller')]));
  const contentList = scroller.append(new Element('div', [token('v2-chat-screen_scroll-content')]));
  const mainRow = contentList.append(new Element('div', [token('v2-chat-screen_item-wrap')], { id: 'v2-msg-owned-name' }));
  const mainArticle = mainRow.append(new Element('article', [
    token('chat-bubble-v2_row'), token('chat-bubble-v2_align-other')
  ], { 'data-chat-message': 'true' }));
  mainArticle.append(new Element('span', [token('chat-bubble-v2_sender-name')], {}, 'Owned Transcript Kin'));
  const document = {
    title: 'Synthetic transcript',
    querySelectorAll(selector) {
      return [main, sheet, ...main.querySelectorAll(selector), ...sheet.querySelectorAll(selector)].filter(node => node.matches(selector));
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  };
  const listener = loadListener({ document });
  const popup = loadGalleryPopup(listener, { document }, { aiName: 'Assistant' });
  setTimeout(() => evalInContext(popup.context, "currentState.ai = 'Mutable Later Name'"), 50);

  await popup.T.handleVoiceCallsExport();

  assert.equal(popup.urls().length, 1, JSON.stringify(popup.statuses()));
  const text = await popup.urls()[0].blob.text();
  assert.match(text, /^# Owned Transcript Kin/m, 'the default Assistant label falls back to the owned transcript sender');
  assert.match(popup.statuses().at(-1).message, /Only the transcript sheet that was already open/);
  assert.match(popup.statuses().at(-1).message, /full turn history inside the already-open transcript could not be verified/);
  assert.doesNotMatch(text, /Mutable Later Name/);
  assert.match(text, /Synthetic full transcript user line\./);
  assert.match(text, /Synthetic full transcript assistant line\./);
  assert.match(popup.clickedAnchor().download, /^Owned_Transcript_Kin_\d{4}-\d{2}-\d{2}\.md$/);
  assert.equal(popup.statuses().at(-1).type, 'info');
});
