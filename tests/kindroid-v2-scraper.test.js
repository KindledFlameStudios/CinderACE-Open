'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const PDFLib = require('../pdf-lib.min.js');
const { loadClassicBundle, evalInContext, REPO_ROOT } = require('./helpers/load-classic.js');

const CHAT_URL = 'https://kindroid.ai/v2/chat/synthetic-conversation';

class TextNode {
  constructor(text) { this.textContent = String(text); this.nodeType = 3; this.parentElement = null; }
  cloneNode() { return new TextNode(this.textContent); }
}

class Element {
  constructor(tag, classes = [], attributes = {}, text = '', rect = null) {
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
    this._rect = rect;
    this.hidden = false;
    this.style = { scrollBehavior: 'smooth', scrollSnapType: 'y mandatory', overflowAnchor: 'auto' };
    this.clientHeight = 0;
    this._scrollTop = 0;
    this._scrollHeight = 0;
  }
  append(child) { child.parentElement = this; this.children.push(child); return child; }
  get childNodes() { return [...(this._text ? [new TextNode(this._text)] : []), ...this.children]; }
  contains(node) { return node === this || this.children.some(child => child instanceof Element && child.contains(node)); }
  insertBefore(child, before) {
    child.parentElement = this;
    const index = this.children.indexOf(before);
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
    return child;
  }
  get textContent() { return this._text + this.children.map(child => String(child.textContent || '')).join(''); }
  set textContent(value) { this._text = String(value); this.children = []; }
  get innerText() { return this.textContent; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
  get scrollTop() { return this._scrollTop; }
  set scrollTop(value) {
    const max = Math.max(0, this.scrollHeight - this.clientHeight);
    this._scrollTop = Math.max(0, Math.min(max, Number(value) || 0));
    if (this.onScrollTop) this.onScrollTop(this._scrollTop);
  }
  get scrollHeight() { return typeof this._scrollHeight === 'function' ? this._scrollHeight() : this._scrollHeight; }
  set scrollHeight(value) { this._scrollHeight = value; }
  matches(selector) {
    if (selector.includes(',')) return selector.split(',').some(part => this.matches(part.trim()));
    if (selector === '[class]') return Boolean(this.className);
    const classPart = selector.match(/^\[class\*="([^"]+)"\]$/);
    if (classPart) return this.className.includes(classPart[1]);
    const attrPart = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    if (attrPart) return this.hasAttribute(attrPart[1]) &&
      (attrPart[2] === undefined || this.getAttribute(attrPart[1]) === attrPart[2]);
    const compound = selector.match(/^([a-z]+)\[([^\]]+)\]$/i);
    if (compound) return this.tagName === compound[1].toUpperCase() && this.matches('[' + compound[2] + ']');
    return this.tagName === selector.toUpperCase();
  }
  querySelectorAll(selector) {
    const output = [];
    const visit = node => node.children.forEach(child => {
      if (child instanceof Element && child.matches(selector)) output.push(child);
      if (child instanceof Element) visit(child);
    });
    visit(this);
    return output;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  cloneNode(deep = false) {
    const clone = new Element(this.tagName, this.className.split(/\s+/).filter(Boolean), this.attributes, this._text,
      this._rect && { ...this._rect });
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
  getBoundingClientRect() {
    if (typeof this._rect === 'function') return this._rect();
    return this._rect || { top: 10, left: 10, width: 600, height: 28, bottom: 38, right: 610 };
  }
  getClientRects() { return [this.getBoundingClientRect()]; }
}

function moduleToken(base) { return `${base}__fixturehash`; }

function messageRow({ id, timestamp, role, content = '', bodyTag = 'p', recapTurns, voice = false, audioUrl = '', voiceMarker = null,
  senderName = 'Synthetic Companion' }) {
  const row = new Element('div', [moduleToken('v2-chat-screen_item-wrap')], {
    'data-chat-timestamp': String(timestamp),
    ...(id ? { id: `v2-msg-${id}` } : {})
  });
  const article = row.append(new Element('article', [
    moduleToken('chat-bubble-v2_row'),
    moduleToken(role === 'user' ? 'chat-bubble-v2_align-self' : 'chat-bubble-v2_align-other')
  ], { 'data-chat-message': 'true', ...(id ? { id: `v2-msg-${id}` } : {}) }));
  if (voice) {
    const surface = article.append(new Element('div', [moduleToken('chat-voice-player-v2_row')], { 'data-chat-message-surface': '', 'data-voice-note': '' }));
    surface.append(new Element('div', [moduleToken('chat-voice-player-v2_controls')]));
    if (audioUrl) surface.append(new Element('audio', [], { src: audioUrl }));
    return row;
  }
  if (recapTurns) {
    const recap = article.append(new Element('div', [moduleToken('chat-bubble-v2_recap-wrap')]));
    const card = recap.append(new Element('div', [moduleToken('chat-bubble-v2_card')]));
    card.append(new Element('div', [moduleToken('chat-bubble-v2_header-row')]));
    const panel = card.append(new Element('div', [moduleToken('chat-bubble-v2_panel')]));
    const list = panel.append(new Element('div', [moduleToken('chat-bubble-v2_panel-list')]));
    recapTurns.forEach(turn => list.append(new Element('div', [
      moduleToken('chat-bubble-v2_mini-bubble'),
      moduleToken(turn.role === 'user' ? 'chat-bubble-v2_mini-bubble-self' : 'chat-bubble-v2_mini-bubble-kin')
    ], {}, turn.content)));
    panel.append(new Element('button', [moduleToken('chat-bubble-v2_view-strip')], {}, 'View'));
    article.append(new Element('button', [moduleToken('chat-bubble-v2_message-actions-trigger')]));
    article.append(new Element('span', [moduleToken('chat-bubble-v2_persona-name')], {}, 'Synthetic User'));
    return row;
  }
  article.append(new Element('h3', [moduleToken('chat-bubble-v2_message-heading')], {}, 'Synthetic sender heading'));
  const wrap = article.append(new Element('div', [moduleToken('chat-bubble-v2_bubble-wrap')]));
  const surface = wrap.append(new Element('div', [moduleToken('chat-bubble-v2_bubble')], { 'data-chat-message-surface': '' }));
  if (voiceMarker !== null) surface.attributes['data-voice-note'] = voiceMarker;
  const body = surface.append(new Element(bodyTag, [moduleToken('chat-bubble-v2_bubble-text')]));
  const lines = String(content).split('\n');
  lines.forEach((line, index) => {
    if (index) body.append(new Element('br'));
    body.append(new TextNode(line));
  });
  surface.append(new Element('button', [moduleToken('chat-bubble-v2_message-actions-trigger')], {}, 'action'));
  article.append(new Element('span', [moduleToken('chat-bubble-v2_sender-name')], {}, senderName));
  return row;
}

function makeChat(rows, { initialScrollTop = 0, loadOlderRow = null } = {}) {
  const main = new Element('div', [moduleToken('chat-shell_main')], { role: 'main' }, '',
    { top: 0, left: 0, width: 1200, height: 400, bottom: 400, right: 1200 });
  const scroller = main.append(new Element('section', [moduleToken('v2-chat-screen_scroller')]));
  scroller.clientHeight = 400;
  const list = scroller.append(new Element('div', [moduleToken('v2-chat-screen_scroll-content')]));
  const header = list.append(new Element('div', [moduleToken('v2-chat-screen_list-header')]));
  header.append(new Element('div', [moduleToken('v2-chat-screen_load-more-slot')], { 'aria-hidden': 'true' }));
  rows.forEach(row => list.append(row));
  const footer = list.append(new Element('div', [moduleToken('v2-chat-screen_list-footer')]));
  const rowHeight = 250;
  scroller._scrollHeight = () => Math.max(scroller.clientHeight,
    40 + rowHeight * list.children.filter(child => child !== header && child !== footer).length + 40);
  scroller._rect = () => ({ top: 0, left: 0, width: 800, height: 400, bottom: 400, right: 800 });
  list._rect = () => ({ top: -scroller.scrollTop, left: 0, width: 800, height: scroller.scrollHeight, bottom: scroller.scrollHeight - scroller.scrollTop, right: 800 });
  const itemIndex = row => list.children.filter(child => child.classList.some(token => token.startsWith('v2-chat-screen_item-wrap'))).indexOf(row);
  for (const row of rows) {
    row._rect = () => {
      const top = 40 + itemIndex(row) * rowHeight - scroller.scrollTop;
      return { top, left: 0, width: 800, height: rowHeight, bottom: top + rowHeight, right: 800 };
    };
  }
  let loadedOlder = false;
  scroller.onScrollTop = top => {
    if (loadOlderRow && !loadedOlder && top <= 2) {
      loadedOlder = true;
      list.insertBefore(loadOlderRow, rows[0]);
      loadOlderRow._rect = () => {
        const topValue = 40 + itemIndex(loadOlderRow) * rowHeight - scroller.scrollTop;
        return { top: topValue, left: 0, width: 800, height: rowHeight, bottom: topValue + rowHeight, right: 800 };
      };
    }
  };
  scroller.scrollTop = initialScrollTop;
  const document = {
    title: 'Kindroid',
    querySelectorAll(selector) {
      if (selector === '[role="main"]') return [main];
      return main.querySelectorAll(selector);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  };
  return { document, scroller, main, list, get loadedOlder() { return loadedOlder; } };
}

function loadListener(chat, bridgeResponse = undefined) {
  let listener;
  const location = { href: CHAT_URL, pathname: '/v2/chat/synthetic-conversation' };
  const bridgeRequests = [];
  const context = vm.createContext({
    document: chat.document,
    window: {
      location,
      getComputedStyle(element) { return { display: 'block', visibility: 'visible', opacity: '1', overflowY: element === chat.scroller ? 'auto' : 'visible' }; }
    },
    chrome: { runtime: {
      onMessage: { addListener(callback) { listener = callback; } },
      ...(bridgeResponse === undefined ? {} : { sendMessage(message) { bridgeRequests.push(message); return Promise.resolve(bridgeResponse); } })
    } },
    URL,
    Date,
    setTimeout,
    clearTimeout
  });
  vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, 'kindroid-scraper.js'), 'utf8'), context,
    { filename: 'kindroid-scraper.js' });
  listener.location = location;
  listener.document = chat.document;
  listener.bridgeRequests = bridgeRequests;
  return listener;
}

function request(listener, requestMessage) {
  return new Promise(resolve => {
    assert.equal(listener(requestMessage, {}, resolve), true);
  });
}

function pdfText(bytes) {
  const raw = Buffer.from(bytes).toString('latin1');
  const fragments = [];
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)) {
    try {
      const stream = zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1');
      for (const item of stream.matchAll(/<([0-9a-f]+)>\s*Tj/gi)) fragments.push(Buffer.from(item[1], 'hex').toString('latin1'));
    } catch {}
  }
  return fragments.join('\n');
}

async function normalizeAndLoadPopup(raw) {
  const bundle = loadClassicBundle([
    'pdf-lib.min.js', 'fontkit.min.js', 'export-themes.js', 'media-fetch.js', 'pdf-export.js',
    'html-safe.js', 'export-core.js', 'popup.js'
  ], { PDFLib, setTimeout, clearTimeout });
  const normalized = evalInContext(bundle.context,
    `CinderACEExportCore.normalizeExportResult(${JSON.stringify(raw)})`);
  assert.equal(normalized.ok, true, normalized.error);
  const snapshot = evalInContext(bundle.context, `CinderACEExportCore.freezeExportSnapshot({
    tab: { id: 7, url: ${JSON.stringify(CHAT_URL)} },
    settings: { platform: 'kindroid', format: 'markdown', names: { user: 'Synthetic User', ai: 'Synthetic Companion' } }
  })`);
  return { bundle, normalized, snapshot };
}

test('V2 public listener captures owned body and preserves identical user messages as separate DOM events', async () => {
  const chat = makeChat([
    messageRow({ id: '1', timestamp: 1700000000001, role: 'assistant', content: 'Synthetic assistant opener.' }),
    messageRow({ id: '2', timestamp: 1700000000002, role: 'user', content: 'Repeat this harmless synthetic text.' }),
    messageRow({ id: '3', timestamp: 1700000000003, role: 'assistant', content: 'A harmless answer between repeats.' }),
    messageRow({ id: '4', timestamp: 1700000000004, role: 'user', content: 'Repeat this harmless synthetic text.', bodyTag: 'div' }),
    messageRow({ id: '5', timestamp: 1700000000005, role: 'user', recapTurns: [
      { role: 'user', content: 'Synthetic recap user one.' },
      { role: 'assistant', content: 'Synthetic recap answer one.' },
      { role: 'user', content: 'Synthetic recap user two.' },
      { role: 'assistant', content: 'Synthetic recap answer two.' }
    ] }),
    messageRow({ id: '6', timestamp: 1700000000006, role: 'assistant', voice: true }),
    messageRow({ id: '7', timestamp: 1700000000007, role: 'assistant', content: '' })
  ]);
  const listener = loadListener(chat);
  const response = await request(listener, {
    command: 'EXTRACT_CONVERSATION', names: { user: 'Synthetic User', ai: 'Synthetic Companion' }, includeAudio: true
  });
  assert.equal((await request(listener, { command: 'EXTRACT_VOICE_CALLS' })).contentType, 'voiceCalls');
  const { bundle, normalized, snapshot } = await normalizeAndLoadPopup(response);
  assert.equal(normalized.partial, true, 'history boundaries and transcript-only limitations remain visible');
  assert.equal(normalized.data.metadata.captureRevision, 'kindroid-v2-dom-reader-v1');
  assert.equal(normalized.data.metadata.coverage.identitySource, 'unique-v2-message-dom-id');
  assert.deepEqual(Array.from(normalized.data.messages, message => message.role), [
    'assistant', 'user', 'assistant', 'user', 'user', 'assistant', 'assistant'
  ]);
  assert.equal(normalized.data.messages[1].content, 'Repeat this harmless synthetic text.');
  assert.equal(normalized.data.messages[3].content, 'Repeat this harmless synthetic text.');
  assert.notEqual(normalized.data.messages[1].timestamp, normalized.data.messages[3].timestamp);
  assert.equal(normalized.data.messages[4].kind, undefined, 'internal event kind stays private to reconciliation');
  assert.equal(normalized.data.messages[4].recapTurns.length, 4);
  assert.match(normalized.data.messages[4].content, /Synthetic User: Synthetic recap user one\./);
  assert.match(normalized.data.messages[4].content, /Synthetic Companion: Synthetic recap answer two\./);
  assert.equal(normalized.data.messages.filter(message => message.isVoiceCall).length, 0,
    'four recap mini-turns remain inside one main conversation event');
  assert.equal(normalized.data.messages.filter(message => message.isVoiceCallRecap).length, 1);
  assert.equal(normalized.data.messages[4].recapScope, 'visible-preview');
  assert.equal(normalized.data.messages.length, 7);
  assert.equal(normalized.data.metadata.audioFiles.length, 0);
  assert.match(normalized.data.messages[5].content, /Voice note/);
  assert.ok(normalized.data.metadata.warnings.some(warning => /Include Audio was enabled, but no fetchable URL/.test(warning)));

  const overrides = { platform: snapshot.platform, user: snapshot.names.user, ai: snapshot.names.ai, threadName: '' };
  for (const format of ['markdown', 'html', 'json', 'jsonl', 'txt']) {
    const output = evalInContext(bundle.context,
      `formatConversation(${JSON.stringify(normalized.data)}, ${JSON.stringify(format)}, [], ${JSON.stringify(overrides)})`);
    assert.match(String(output), /Repeat this harmless synthetic text\./, `${format} keeps both same-text message bodies`);
    assert.match(String(output), /Synthetic recap answer two\./, `${format} keeps nested recap turns`);
    if (format === 'json') {
      const parsed = JSON.parse(output);
      const exportedMessages = Array.isArray(parsed.messages) ? parsed.messages : parsed.conversation?.messages;
      assert.ok(Array.isArray(exportedMessages));
      assert.equal(exportedMessages.length, 7, 'JSON leaves the visible recap as one event');
    }
  }
  const pdf = await evalInContext(bundle.context,
    `CinderACEPdfExport.generateConversationPdf({
      metadata: ${JSON.stringify(normalized.data.metadata)}, messages: ${JSON.stringify(normalized.data.messages)},
      names: { user: 'Synthetic User', ai: 'Synthetic Companion' }, platform: 'kindroid'
    }, { platform: 'kindroid', includeImages: false, capturePartial: true })`);
  const extracted = pdfText(pdf);
  assert.match(extracted, /Repeat this harmless synthetic text\./);
  assert.match(extracted, /Synthetic recap answer two\./);
  assert.match(extracted, /PARTIAL/);

  const richChat = makeChat([messageRow({
    id: 'rich', timestamp: 1700000000010, role: 'assistant', content: 'First rich paragraph.\nSecond rich paragraph.'
  })]);
  const richResponse = await request(loadListener(richChat), { command: 'EXTRACT_CONVERSATION' });
  assert.equal(richResponse.messages[0].content, 'First rich paragraph.\nSecond rich paragraph.');
});

test('V2 Include Audio joins only the broker-verified wrapper identity and skips the bridge when disabled', async () => {
  const source = 'https://storage.kindroid.ai/Users/synthetic/voice/clip.mp3';
  const id = 'v2-msg-audio-row';
  const rows = [messageRow({ id: 'audio-row', timestamp: 1700000000500, role: 'assistant', voice: true })];
  const enabled = loadListener(makeChat(rows), {
    success: true, status: 'complete', sourceDocumentId: 'synthetic-document',
    records: [{ id, status: 'ready', url: source }]
  });
  // The real item-wrap receives the native ID; keep the message article ID
  // deliberately different so the fixture catches article-only lookups.
  const row = enabled.document.querySelector('[data-chat-timestamp]');
  assert.ok(row);
  row.querySelector('article').setAttribute('id', 'v2-msg-article-decoy');
  const captured = await request(enabled, {
    command: 'EXTRACT_CONVERSATION', includeAudio: true,
    names: { user: 'Synthetic User', ai: 'Synthetic Companion' }
  });
  assert.equal(enabled.bridgeRequests.length, 1);
  assert.deepEqual(Array.from(enabled.bridgeRequests[0].ids), [id]);
  assert.equal(captured.messages[0].audioUrl, source);
  assert.equal(captured.messages[0].hasAudio, true);
  assert.equal(captured.messages[0].captureStatus, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(captured.metadata.audioFiles)), [
    { src: source, sender: 'Kindroid', duration: '' }
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(captured.kindroidV2AudioBindings)), [
    { id, url: source, sourceDocumentId: 'synthetic-document', ordinal: 0 }
  ]);
  assert.equal(captured.metadata.warnings.some(warning => /no fetchable URL/.test(warning)), false,
    'a verified source clears the transient missing-source warning');

  const disabled = loadListener(makeChat([
    messageRow({ id: 'audio-off', timestamp: 1700000000501, role: 'assistant', voice: true })
  ]), { success: true, sourceDocumentId: 'unexpected', records: [] });
  const withoutAudio = await request(disabled, { command: 'EXTRACT_CONVERSATION', includeAudio: false });
  assert.equal(disabled.bridgeRequests.length, 0);
  assert.equal(withoutAudio.kindroidV2AudioBindings, undefined);
  assert.equal(withoutAudio.metadata.audioFiles.length, 0);
});

test('V2 Include Audio keeps an ID-free per-row receipt when the source is unsupported', async () => {
  const id = 'v2-msg-unavailable-audio';
  const listener = loadListener(makeChat([
    messageRow({ id: 'unavailable-audio', timestamp: 1700000000502, role: 'assistant', voice: true })
  ]), {
    success: true, status: 'complete', sourceDocumentId: 'synthetic-document',
    records: [{ id, status: 'source-unsupported' }]
  });
  listener.document.querySelector('[data-chat-timestamp]').querySelector('article').setAttribute('id', 'v2-msg-article-decoy');
  const captured = await request(listener, { command: 'EXTRACT_CONVERSATION', includeAudio: true });
  assert.equal(captured.metadata.audioFiles.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(captured.kindroidV2AudioFailures)), [
    { voiceOrdinal: 0, status: 'source-unsupported' }
  ]);
  assert.equal(JSON.stringify(captured.kindroidV2AudioFailures).includes(id), false);
  assert.ok(captured.metadata.warnings.some(warning => /voice-note source path was unsupported/.test(warning)));
});

test('V2 normal conversation extraction replaces recap previews with identity-verified full transcripts in place', async () => {
  const makeRecap = (id, timestamp, preview) => messageRow({ id, timestamp, role: 'assistant', recapTurns: [
    { role: 'user', content: `${preview} user preview.` },
    { role: 'assistant', content: `${preview} assistant preview.` }
  ] });
  const recaps = [
    makeRecap('full-call-recap-a', 1700000000511, 'Synthetic first'),
    makeRecap('full-call-recap-b', 1700000000513, 'Synthetic second'),
    makeRecap('full-call-recap-c', 1700000000515, 'Synthetic third')
  ];
  const chat = makeChat([
    messageRow({ id: 'before-call', timestamp: 1700000000510, role: 'user', content: 'Synthetic before first call.' }),
    recaps[0],
    messageRow({ id: 'between-call-a', timestamp: 1700000000512, role: 'assistant', content: 'Synthetic between first and second.' }),
    recaps[1],
    messageRow({ id: 'between-call-b', timestamp: 1700000000514, role: 'user', content: 'Synthetic between second and third.' }),
    recaps[2],
    messageRow({ id: 'after-call', timestamp: 1700000000516, role: 'assistant', content: 'Synthetic after third call.' })
  ]);
  const transcriptData = [
    [['user', 'First call user turn.'], ['assistant', 'First call answer.']],
    [['user', 'Second call user turn.'], ['assistant', 'Second call answer.']],
    [['user', 'Third call user turn.'], ['assistant', 'Third call answer.']]
  ];
  const sheets = transcriptData.map((turns, index) => {
    const sheet = new Element('aside', [moduleToken('call-transcript-sheet-v2_content')]);
    sheet.hidden = true;
    const list = sheet.append(new Element('div', [moduleToken('call-transcript-sheet-v2_list')]));
    for (const [role, content] of turns) {
      const article = list.append(new Element('article', [moduleToken('chat-bubble-v2_row'),
        moduleToken(role === 'user' ? 'chat-bubble-v2_align-self' : 'chat-bubble-v2_align-other')],
      { 'data-chat-message': 'true' }));
      article.append(new Element('div', [], { 'data-chat-message-surface': '' }))
        .append(new Element('p', [moduleToken('chat-bubble-v2_bubble-text')], {}, content));
    }
    sheet.append(new Element('button', [], { 'data-v2-sheet-close': '' }, 'Close')).click = () => { sheet.hidden = true; };
    recaps[index].querySelector('[class*="chat-bubble-v2_view-strip"]').click = () => { sheet.hidden = false; };
    return sheet;
  });
  const originalQuery = chat.document.querySelectorAll.bind(chat.document);
  chat.document.querySelectorAll = selector => {
    if (selector === '[role="main"]') return originalQuery(selector);
    const roots = [chat.main, ...sheets];
    return roots.flatMap(root => [root, ...root.querySelectorAll(selector)]).filter(node => node.matches(selector));
  };
  const captured = await request(loadListener(chat), {
    command: 'EXTRACT_CONVERSATION', includeVoiceCalls: true,
    names: { user: 'Synthetic User', ai: 'Synthetic Kin' }
  });
  assert.deepEqual(Array.from(captured.messages, message => message.role), ['user', 'system', 'assistant', 'system', 'user', 'system', 'assistant']);
  assert.equal(captured.messages[0].content, 'Synthetic before first call.');
  assert.equal(captured.messages[2].content, 'Synthetic between first and second.');
  assert.equal(captured.messages[4].content, 'Synthetic between second and third.');
  assert.equal(captured.messages[6].content, 'Synthetic after third call.');
  const merged = captured.messages.filter(message => message.isVoiceCall);
  assert.equal(merged.length, 3);
  assert.deepEqual(Array.from(merged, message => message.voiceCallTurns[0].content), [
    'First call user turn.', 'Second call user turn.', 'Third call user turn.'
  ]);
  assert.deepEqual(Array.from(merged, message => message.voiceCallTurns[1].content), [
    'First call answer.', 'Second call answer.', 'Third call answer.'
  ]);
  assert.ok(captured.messages.filter(message => message.isVoiceCallRecap).length === 0,
    'all three recap previews are replaced instead of being duplicated');
  assert.equal(JSON.stringify(captured).includes('recapIdentity'), false);
  assert.equal(JSON.stringify(captured).includes('v2-msg-full-call-recap'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(captured, 'kindroidV2RecapBindings'), false);
  assert.ok(sheets.every(sheet => sheet.hidden));
  assert.equal(captured.metadata.voiceCallTranscriptsMerged, 3);
});

test('V2 normal extraction preserves the preview if its recap identity changes during a transcript modal await', async () => {
  const recap = messageRow({ id: 'changing-full-call', timestamp: 1700000000513, role: 'assistant', recapTurns: [
    { role: 'user', content: 'Synthetic visible preview.' },
    { role: 'assistant', content: 'Synthetic preview response.' }
  ] });
  const chat = makeChat([recap]);
  const sheet = new Element('aside', [moduleToken('call-transcript-sheet-v2_content')]);
  sheet.hidden = true;
  const list = sheet.append(new Element('div', [moduleToken('call-transcript-sheet-v2_list')]));
  const article = list.append(new Element('article', [moduleToken('chat-bubble-v2_row'), moduleToken('chat-bubble-v2_align-other')],
    { 'data-chat-message': 'true' }));
  article.append(new Element('div', [], { 'data-chat-message-surface': '' }))
    .append(new Element('p', [moduleToken('chat-bubble-v2_bubble-text')], {}, 'Synthetic full transcript.'));
  const close = sheet.append(new Element('button', [], { 'data-v2-sheet-close': '' }, 'Close'));
  close.click = () => { sheet.hidden = true; recap.setAttribute('id', 'v2-msg-replaced-after-capture'); };
  recap.querySelector('[class*="chat-bubble-v2_view-strip"]').click = () => { sheet.hidden = false; };
  const originalQuery = chat.document.querySelectorAll.bind(chat.document);
  chat.document.querySelectorAll = selector => {
    if (selector === '[role="main"]') return originalQuery(selector);
    const roots = [chat.main, sheet];
    return roots.flatMap(root => [root, ...root.querySelectorAll(selector)]).filter(node => node.matches(selector));
  };
  const result = await request(loadListener(chat), {
    command: 'EXTRACT_CONVERSATION', includeVoiceCalls: true,
    names: { user: 'Synthetic User', ai: 'Synthetic Kin' }
  });
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].isVoiceCallRecap, true);
  assert.match(result.messages[0].content, /Synthetic visible preview/);
  assert.doesNotMatch(result.messages[0].content, /Synthetic full transcript/);
  assert.ok(result.metadata.warnings.some(warning => /recap|identity|full call/i.test(warning)), JSON.stringify(result.metadata.warnings));
});

test('V2 bounded top traversal collects prepended history, preserves duplicate timestamps by window rank, and restores anchor', async () => {
  const rows = [
    messageRow({ id: 'same-id', timestamp: 1700000000010, role: 'user', content: 'Identical synthetic duplicate.' }),
    messageRow({ id: 'same-id', timestamp: 1700000000011, role: 'user', content: 'Identical synthetic duplicate.' }),
    messageRow({ id: '', timestamp: 1700000000012, role: 'assistant', content: 'Timestamp bucket synthetic reply.' })
  ];
  const older = messageRow({ id: 'older', timestamp: 1699999999999, role: 'assistant', content: 'Prepended synthetic older reply.' });
  const chat = makeChat(rows, { initialScrollTop: 300, loadOlderRow: older });
  const listener = loadListener(chat);
  const response = await request(listener, { command: 'EXTRACT_CONVERSATION' });
  assert.equal(response.platform, 'kindroid');
  assert.equal(chat.loadedOlder, true, 'native scrollTop near top triggers the current older-history path');
  assert.deepEqual(Array.from(response.messages, message => message.content), [
    'Prepended synthetic older reply.',
    'Identical synthetic duplicate.',
    'Identical synthetic duplicate.',
    'Timestamp bucket synthetic reply.'
  ]);
  assert.ok(response.metadata.coverage.viewportRestored);
  assert.ok(response.metadata.coverage.topPositionReached);
  assert.ok(response.metadata.coverage.bottomPositionReached);
  assert.equal(response.metadata.coverage.oldestVerified, false);
  assert.equal(response.metadata.coverage.newestVerified, false);
  assert.ok(response.metadata.warnings.some(warning => /oldest history boundary could not be verified/.test(warning)));
  assert.equal(chat.scroller.style.scrollBehavior, 'smooth');
  assert.equal(chat.scroller.style.scrollSnapType, 'y mandatory');
  assert.equal(chat.scroller.style.overflowAnchor, 'auto');
});

test('V2 duplicate native IDs fall back to timestamp-role buckets without collapsing repeated content', async () => {
  const chat = makeChat([
    messageRow({ id: 'collision', timestamp: 1700000000020, role: 'user', content: 'Two identical occurrences.' }),
    messageRow({ id: 'collision', timestamp: 1700000000021, role: 'user', content: 'Two identical occurrences.' })
  ]);
  const response = await request(loadListener(chat), { command: 'EXTRACT_CONVERSATION' });
  assert.equal(response.messages.length, 2);
  assert.deepEqual(Array.from(response.messages, message => message.content), [
    'Two identical occurrences.', 'Two identical occurrences.'
  ]);
  assert.ok(response.metadata.coverage.identitySource.includes('timestamp-role-window-bucket'));
  assert.ok(response.metadata.warnings.some(warning => /DOM message ID was duplicated/.test(warning)));
});

test('V2 unique native ID hydrates its existing empty event instead of adding a second record', async () => {
  const row = messageRow({ id: 'hydrating', timestamp: 1700000000025, role: 'assistant', content: '' });
  const body = row.querySelector('[class*="chat-bubble-v2_bubble-text"]');
  setTimeout(() => body.append(new TextNode('Hydrated synthetic body text.')), 150);
  const response = await request(loadListener(makeChat([row])), { command: 'EXTRACT_CONVERSATION' });
  assert.equal(response.messages.length, 1);
  assert.equal(response.messages[0].content, 'Hydrated synthetic body text.');
  assert.ok(!response.metadata.warnings.some(warning => /native message ID changed content/.test(warning)));
});

test('V2 recap warning from a transient ambiguous snapshot clears after the same native row resolves', async () => {
  const row = messageRow({ id: 'recap-hydrating', timestamp: 1700000000028, role: 'assistant', recapTurns: [
    { role: 'user', content: 'Synthetic recap prompt.' },
    { role: 'assistant', content: 'Synthetic recap reply.' }
  ] });
  const article = row.querySelector('article');
  const wrap = article.querySelector('[class*="chat-bubble-v2_recap-wrap"]');
  const card = wrap.children[0];
  const secondPanel = card.children[1].cloneNode(true);
  card.append(secondPanel);
  setTimeout(() => secondPanel.remove(), 150);

  const response = await request(loadListener(makeChat([row])), { command: 'EXTRACT_CONVERSATION' });
  assert.equal(response.messages.length, 1);
  assert.equal(response.messages[0].isVoiceCallRecap, true);
  assert.match(response.messages[0].content, /Synthetic recap reply\./);
  assert.equal(response.messages[0].captureStatus, undefined);
  assert.ok(!response.metadata.warnings.some(warning => /did not expose one unambiguous visible transcript panel/.test(warning)),
    'transient row warning is taken from the final retained snapshot');
  assert.ok(response.metadata.warnings.some(warning => /oldest history boundary could not be verified/.test(warning)),
    'sticky traversal/boundary warnings remain');
});

test('V2 recap that remains ambiguous keeps its warning and unresolved coverage', async () => {
  const row = messageRow({ id: 'recap-stays-ambiguous', timestamp: 1700000000029, role: 'assistant', recapTurns: [
    { role: 'user', content: 'Synthetic recap prompt.' },
    { role: 'assistant', content: 'Synthetic recap reply.' }
  ] });
  const wrap = row.querySelector('[class*="chat-bubble-v2_recap-wrap"]');
  const card = wrap.children[0];
  card.append(card.children[1].cloneNode(true));

  const response = await request(loadListener(makeChat([row])), { command: 'EXTRACT_CONVERSATION' });
  assert.equal(response.messages.length, 1);
  assert.equal(response.messages[0].captureStatus, 'unresolved');
  assert.equal(response.messages[0].content, '');
  assert.ok(response.metadata.warnings.some(warning => /did not expose one unambiguous visible transcript panel/.test(warning)));
  assert.equal(response.metadata.coverage.unresolvedRows, 1);
});

test('V2 fallback row whose timestamp changes preserves both same-body occurrences', async () => {
  const row = messageRow({ id: '', timestamp: 1700000000026, role: 'user', content: 'Same harmless fallback body.' });
  setTimeout(() => row.setAttribute('data-chat-timestamp', '1700000000027'), 150);
  const response = await request(loadListener(makeChat([row])), { command: 'EXTRACT_CONVERSATION' });
  assert.equal(response.messages.length, 2);
  assert.deepEqual(Array.from(response.messages, message => message.content), [
    'Same harmless fallback body.', 'Same harmless fallback body.'
  ]);
  assert.deepEqual(Array.from(response.messages, message => message.timestamp), [
    '2023-11-14T22:13:20.026Z', '2023-11-14T22:13:20.027Z'
  ]);
  assert.ok(response.metadata.warnings.some(warning => /row changed its fallback identity across windows/.test(warning)));
});

test('V2 voice-note event never invents transcript or audio URL and warns when Include Audio is requested', async () => {
  const chat = makeChat([messageRow({ id: 'voice', timestamp: 1700000000030, role: 'assistant', voice: true })]);
  const response = await request(loadListener(chat), { command: 'EXTRACT_CONVERSATION', includeAudio: true });
  assert.equal(response.messages.length, 1);
  assert.equal(response.messages[0].isVoiceNote, true);
  assert.equal(response.messages[0].audioUrl, '');
  assert.equal(response.metadata.audioFiles.length, 0);
  assert.ok(response.metadata.warnings.some(warning => /Include Audio was enabled, but no fetchable URL/.test(warning)));
  assert.equal(response.metadata.coverage.oldestVerified, false);

  const ordinary = await request(loadListener(makeChat([messageRow({
    id: 'ordinary-marker', timestamp: 1700000000031, role: 'assistant',
    content: 'Readable text remains an ordinary event.', voiceMarker: 'false'
  })])), { command: 'EXTRACT_CONVERSATION', includeAudio: false });
  assert.equal(ordinary.messages[0].isVoiceNote, undefined);
  assert.equal(ordinary.messages[0].content, 'Readable text remains an ordinary event.');
  assert.equal(ordinary.metadata.audioFiles.length, 0);
  assert.ok(!ordinary.metadata.warnings.some(warning => /Include Audio was enabled/.test(warning)));

  const unrequestedVoice = await request(loadListener(makeChat([messageRow({
    id: 'unrequested-voice', timestamp: 1700000000032, role: 'assistant', voice: true
  })])), { command: 'EXTRACT_CONVERSATION', includeAudio: false });
  assert.equal(unrequestedVoice.messages[0].isVoiceNote, true);
  assert.equal(unrequestedVoice.messages[0].captureStatus, undefined);
  assert.ok(!unrequestedVoice.metadata.warnings.some(warning => /Include Audio was enabled/.test(warning)));
});

test('V2 voice-call command reads only the owned open transcript and leaves the user sheet open', async () => {
  const chat = makeChat([]);
  const sheet = new Element('aside', [moduleToken('call-transcript-sheet-v2_content')]);
  sheet.hidden = false;
  const list = sheet.append(new Element('div', [moduleToken('call-transcript-sheet-v2_list')]));
  const userArticle = list.append(new Element('article', [
    moduleToken('chat-bubble-v2_row'), moduleToken('chat-bubble-v2_align-self')
  ], { 'data-chat-message': 'true' }));
  userArticle.append(new Element('h3', [moduleToken('chat-bubble-v2_message-heading')], {}, 'Hidden heading must not export'));
  const userSurface = userArticle.append(new Element('div', [], { 'data-chat-message-surface': '' }));
  userSurface.append(new Element('p', [moduleToken('chat-bubble-v2_bubble-text')], {}, 'Synthetic user transcript line.'));
  userArticle.append(new Element('button', [moduleToken('chat-bubble-v2_message-actions-trigger')], {}, 'Action UI must not export'));

  const assistantArticle = list.append(new Element('article', [
    moduleToken('chat-bubble-v2_row'), moduleToken('chat-bubble-v2_align-other')
  ], { 'data-chat-message': 'true' }));
  const assistantSurface = assistantArticle.append(new Element('div', [], { 'data-chat-message-surface': '' }));
  const assistantBody = assistantSurface.append(new Element('p', [moduleToken('chat-bubble-v2_bubble-text')]));
  assistantBody.append(new TextNode('Synthetic assistant transcript line one.'));
  assistantBody.append(new Element('br'));
  assistantBody.append(new TextNode('Synthetic assistant transcript line two.'));

  const originalQuery = chat.document.querySelectorAll.bind(chat.document);
  chat.document.querySelectorAll = selector => {
    if (selector === '[role="main"]') return originalQuery(selector);
    const roots = [chat.main, sheet];
    return roots.flatMap(root => [root, ...root.querySelectorAll(selector)]).filter(node => node.matches(selector));
  };
  const listener = loadListener(chat);
  const result = await request(listener, {
    command: 'EXTRACT_VOICE_CALLS', names: { user: 'Synthetic User', ai: 'Synthetic Companion' }
  });

  assert.equal(result.contentType, 'voiceCalls', JSON.stringify(result));
  assert.equal(result.metadata.scope, 'currently-open-transcript-only');
  assert.equal(result.metadata.coverage.partial, true);
  assert.equal(result.voiceCalls.length, 1);
  assert.equal(result.voiceCalls[0].voiceCallTurns.length, 2);
  assert.deepEqual(Array.from(result.voiceCalls[0].voiceCallTurns, turn => [turn.role, turn.speaker, turn.content]), [
    ['user', 'Synthetic User', 'Synthetic user transcript line.'],
    ['assistant', 'Synthetic Companion', 'Synthetic assistant transcript line one.\nSynthetic assistant transcript line two.']
  ]);
  assert.ok(result.voiceCalls[0].isVoiceCall);
  assert.equal(sheet.hidden, false, 'the user-owned transcript sheet is not closed or modified');
  assert.ok(result.metadata.warnings.some(warning => /other call recaps were not opened/.test(warning)));
  assert.ok(result.metadata.warnings.some(warning => /full turn history inside the already-open transcript could not be verified/.test(warning)));
});

test('V2 voice-call command rejects empty transcript sheets and stops when their source changes', async () => {
  const makeOpenSheet = () => {
    const chat = makeChat([]);
    const sheet = new Element('aside', [moduleToken('call-transcript-sheet-v2_content')]);
    const list = sheet.append(new Element('div', [moduleToken('call-transcript-sheet-v2_list')]));
    const originalQuery = chat.document.querySelectorAll.bind(chat.document);
    chat.document.querySelectorAll = selector => {
      if (selector === '[role="main"]') return originalQuery(selector);
      const roots = [chat.main, sheet];
      return roots.flatMap(root => [root, ...root.querySelectorAll(selector)]).filter(node => node.matches(selector));
    };
    return { chat, sheet, list };
  };

  const emptyFixture = makeOpenSheet();
  const emptyResult = await request(loadListener(emptyFixture.chat), { command: 'EXTRACT_VOICE_CALLS' });
  assert.match(emptyResult.error, /did not contain readable message bodies/);
  assert.equal(emptyResult.voiceCalls, undefined, 'an empty sheet is not counted as a captured call');

  const changingFixture = makeOpenSheet();
  changingFixture.list.clientHeight = 200;
  changingFixture.list.scrollHeight = 600;
  const changingListener = loadListener(changingFixture.chat);
  setTimeout(() => { changingListener.location.href = 'https://kindroid.ai/v2/chat/another-synthetic-chat'; }, 80);
  const changedResult = await request(changingListener, { command: 'EXTRACT_VOICE_CALLS' });
  assert.match(changedResult.error, /changed during export/);
  assert.equal(changedResult.voiceCalls, undefined);
});

test('V2 voice-call batch preserves a sheet after trusted user input changes ownership', async () => {
  const recapRow = messageRow({ id: 'guarded-call', timestamp: 1700000000045, role: 'assistant', recapTurns: [
    { role: 'user', content: 'Synthetic preview.' }, { role: 'assistant', content: 'Synthetic reply.' }
  ] });
  const chat = makeChat([
    messageRow({ id: 'guard-before-1', timestamp: 1700000000041, role: 'user', content: 'Synthetic filler one.' }),
    messageRow({ id: 'guard-before-2', timestamp: 1700000000042, role: 'assistant', content: 'Synthetic filler two.' }),
    recapRow
  ]);
  const sheet = new Element('aside', [moduleToken('call-transcript-sheet-v2_content')]);
  sheet.hidden = true;
  const list = sheet.append(new Element('div', [moduleToken('call-transcript-sheet-v2_list')]));
  const article = list.append(new Element('article', [moduleToken('chat-bubble-v2_row'), moduleToken('chat-bubble-v2_align-other')], { 'data-chat-message': 'true' }));
  const surface = article.append(new Element('div', [], { 'data-chat-message-surface': '' }));
  surface.append(new Element('p', [moduleToken('chat-bubble-v2_bubble-text')], {}, 'Synthetic transcript body.'));
  let closeClicks = 0;
  const close = sheet.append(new Element('button', [], { 'data-v2-sheet-close': '' }, 'Close'));
  close.click = () => { closeClicks++; sheet.hidden = true; };
  const view = recapRow.querySelector('[class*="chat-bubble-v2_view-strip"]');
  view.click = () => {
    sheet.hidden = false;
    setTimeout(() => {
      documentListeners.pointerdown?.({ isTrusted: true });
      chat.scroller.scrollTop = 200;
    }, 25);
  };

  const originalQuery = chat.document.querySelectorAll.bind(chat.document);
  chat.document.querySelectorAll = selector => {
    if (selector === '[role="main"]') return originalQuery(selector);
    const roots = [chat.main, sheet];
    return roots.flatMap(root => [root, ...root.querySelectorAll(selector)]).filter(node => node.matches(selector));
  };
  const documentListeners = {};
  const removedListeners = new Set();
  chat.document.addEventListener = (type, listener) => { documentListeners[type] = listener; };
  chat.document.removeEventListener = (type, listener) => {
    if (documentListeners[type] === listener) removedListeners.add(type);
  };
  const result = await request(loadListener(chat), { command: 'EXTRACT_VOICE_CALLS' });

  assert.equal(result.voiceCalls.length, 0, 'the transcript is not parsed after the user intervenes');
  assert.equal(sheet.hidden, false, 'the user-promoted sheet remains visible');
  assert.equal(closeClicks, 0, 'the exporter does not close a sheet after ownership becomes ambiguous');
  assert.equal(chat.scroller.scrollTop, 200, 'the final batch cleanup does not overwrite the user-selected chat position');
  assert.ok(result.metadata.warnings.some(warning => /trusted user input/.test(warning)));
  assert.deepEqual(Array.from(removedListeners).sort(), ['keydown', 'pointerdown', 'touchstart', 'wheel']);
});

test('V2 voice-call command opens one owned recap transcript and closes only its job-opened sheet', async () => {
  const row = messageRow({ id: 'call-recap', timestamp: 1700000000040, role: 'assistant', recapTurns: [
    { role: 'user', content: 'Synthetic recap preview only.' },
    { role: 'assistant', content: 'Synthetic recap response.' }
  ] });
  const chat = makeChat([row]);
  const sheet = new Element('aside', [moduleToken('call-transcript-sheet-v2_content')]);
  sheet.hidden = true;
  const list = sheet.append(new Element('div', [moduleToken('call-transcript-sheet-v2_list')]));
  const article = list.append(new Element('article', [
    moduleToken('chat-bubble-v2_row'), moduleToken('chat-bubble-v2_align-other')
  ], { 'data-chat-message': 'true' }));
  const surface = article.append(new Element('div', [], { 'data-chat-message-surface': '' }));
  surface.append(new Element('p', [moduleToken('chat-bubble-v2_bubble-text')], {}, 'Synthetic full transcript body.'));
  const loadingMore = sheet.append(new Element('div', [moduleToken('call-transcript-sheet-v2_loading-more')]));
  loadingMore.hidden = true;
  list.clientHeight = 300;
  list.scrollHeight = 800;
  let listTop = 37;
  let requestedNextPage = false;
  Object.defineProperty(list, 'scrollTop', {
    get() { return listTop; },
    set(value) {
      listTop = Number(value) || 0;
      if (listTop > 400 && !requestedNextPage) {
        requestedNextPage = true;
        loadingMore.hidden = false;
        setTimeout(() => {
          const repeatedArticle = new Element('article', [
            moduleToken('chat-bubble-v2_row'), moduleToken('chat-bubble-v2_align-other')
          ], { 'data-chat-message': 'true' });
          const repeatedSurface = repeatedArticle.append(new Element('div', [], { 'data-chat-message-surface': '' }));
          repeatedSurface.append(new Element('p', [moduleToken('chat-bubble-v2_bubble-text')], {}, 'Synthetic full transcript body.'));
          list.append(repeatedArticle);
          list.scrollHeight = 600;
          loadingMore.hidden = true;
        }, 180);
      }
    }
  });
  const close = sheet.append(new Element('button', [], { 'data-v2-sheet-close': '' }, 'Close'));
  close.click = () => { sheet.hidden = true; };
  const view = row.querySelector('[class*="chat-bubble-v2_view-strip"]');
  view.click = () => { sheet.hidden = false; };

  const originalQuery = chat.document.querySelectorAll.bind(chat.document);
  chat.document.querySelectorAll = selector => {
    if (selector === '[role="main"]') return originalQuery(selector);
    const roots = [chat.main, sheet];
    return roots.flatMap(root => [root, ...root.querySelectorAll(selector)]).filter(node => node.matches(selector));
  };
  const listener = loadListener(chat);
  const result = await request(listener, { command: 'EXTRACT_VOICE_CALLS', names: { ai: 'Synthetic Companion' } });

  assert.equal(result.metadata.scope, 'loaded-recap-cards');
  assert.equal(result.metadata.coverage.loadedRecapCards, 1);
  assert.equal(result.voiceCalls.length, 1);
  assert.deepEqual(Array.from(result.voiceCalls[0].voiceCallTurns, turn => turn.content), [
    'Synthetic full transcript body.', 'Synthetic full transcript body.'
  ], 'same-text rows appended by transcript pagination remain separate ordered turns');
  assert.equal(sheet.hidden, true, 'only the sheet opened by this export is closed');
  assert.equal(list.scrollTop, 37, 'transcript list position is restored after bounded pagination');
  assert.equal(result.voiceCalls[0].recapIndex, 1);
  assert.ok(result.metadata.warnings.some(warning => /currently loaded in the chat DOM/.test(warning)));
  assert.ok(result.metadata.warnings.some(warning => /completeness could not be verified/.test(warning)));
});

test('V2 voice-call batch loads older chat rows before opening recap sheets in DOM order', async () => {
  const olderCall = messageRow({ id: 'older-call', timestamp: 1699999999990, role: 'assistant', recapTurns: [
    { role: 'user', content: 'Older recap preview.' }, { role: 'assistant', content: 'Older recap response.' }
  ] });
  const recentCall = messageRow({ id: 'recent-call', timestamp: 1700000000050, role: 'assistant', recapTurns: [
    { role: 'user', content: 'Recent recap preview.' }, { role: 'assistant', content: 'Recent recap response.' }
  ] });
  const chat = makeChat([
    messageRow({ id: 'ordinary-kin-name', timestamp: 1700000000048, role: 'assistant', content: 'Ordinary assistant row.',
      senderName: 'Owned Synthetic Kin' }),
    messageRow({ id: 'ordinary', timestamp: 1700000000049, role: 'user', content: 'Ordinary chat row.' }), recentCall
  ], { initialScrollTop: 100, loadOlderRow: olderCall });
  const ordinaryRow = chat.list.children.find(child => child.getAttribute('data-chat-timestamp') === '1700000000049');
  const originalOrdinaryTop = ordinaryRow.getBoundingClientRect().top;

  const makeSheet = content => {
    const sheet = new Element('aside', [moduleToken('call-transcript-sheet-v2_content')]);
    sheet.hidden = true;
    const list = sheet.append(new Element('div', [moduleToken('call-transcript-sheet-v2_list')]));
    const article = list.append(new Element('article', [
      moduleToken('chat-bubble-v2_row'), moduleToken('chat-bubble-v2_align-other')
    ], { 'data-chat-message': 'true' }));
    const surface = article.append(new Element('div', [], { 'data-chat-message-surface': '' }));
    surface.append(new Element('p', [moduleToken('chat-bubble-v2_bubble-text')], {}, content));
    article.append(new Element('span', [moduleToken('chat-bubble-v2_sender-name')], {}, 'Owned Synthetic Kin'));
    const close = sheet.append(new Element('button', [], { 'data-v2-sheet-close': '' }, 'Close'));
    close.click = () => { sheet.hidden = true; };
    return sheet;
  };
  const oldSheet = makeSheet('Older full transcript.');
  const recentSheet = makeSheet('Recent full transcript.');
  olderCall.querySelector('[class*="chat-bubble-v2_view-strip"]').click = () => { oldSheet.hidden = false; };
  recentCall.querySelector('[class*="chat-bubble-v2_view-strip"]').click = () => { recentSheet.hidden = false; };
  const originalQuery = chat.document.querySelectorAll.bind(chat.document);
  chat.document.querySelectorAll = selector => {
    if (selector === '[role="main"]') return originalQuery(selector);
    const roots = [chat.main, oldSheet, recentSheet];
    return roots.flatMap(root => [root, ...root.querySelectorAll(selector)]).filter(node => node.matches(selector));
  };

  const result = await request(loadListener(chat), { command: 'EXTRACT_VOICE_CALLS', names: { ai: 'Assistant' } });

  assert.equal(chat.loadedOlder, true, 'the existing native V2 history traversal loaded the older recap');
  assert.equal(result.voiceCalls.length, 2);
  assert.deepEqual(Array.from(result.voiceCalls, call => call.voiceCallTurns[0].content), [
    'Older full transcript.', 'Recent full transcript.'
  ]);
  assert.equal(result.metadata.companionName, 'Owned Synthetic Kin',
    'a generic popup AI default falls back to the owned assistant sender in retained chat history');
  assert.deepEqual(Array.from(result.voiceCalls[0].voiceCallTurns, turn => turn.speaker), ['Owned Synthetic Kin']);
  assert.equal(result.metadata.coverage.loadedRecapCards, 2);
  assert.equal(ordinaryRow.getBoundingClientRect().top, originalOrdinaryTop,
    'V2 history traversal restores the original visible row anchor after older rows prepend');
  assert.equal(oldSheet.hidden, true);
  assert.equal(recentSheet.hidden, true);
});
