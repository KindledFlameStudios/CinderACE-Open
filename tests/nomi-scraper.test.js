'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const PDFLib = require('../pdf-lib.min.js');
const { loadClassicBundle, evalInContext, REPO_ROOT } = require('./helpers/load-classic.js');

const ACTUAL_BODY = 'A harmless synthetic user message for export coverage.';
const CLOCK_BODY = '9:41 PM';

class FixtureNode {
  constructor(tag, className = '', text = '') {
    this.tagName = String(tag).toUpperCase();
    this.className = className;
    this.children = [];
    this.parentElement = null;
    this._text = String(text);
    this.classList = { contains: token => this.className.split(/\s+/).includes(token) };
  }
  append(child) { child.parentElement = this; this.children.push(child); return child; }
  get textContent() { return this._text + this.children.map(child => child.textContent || '').join(''); }
  set textContent(value) { this._text = String(value); this.children = []; }
  matches(selector) {
    const selectors = selector.split(',').map(part => part.trim());
    return selectors.some(part => {
      const classMatch = part.match(/^\[class\*="([^"]+)"\]$/);
      if (classMatch) return this.className.includes(classMatch[1]);
      if (part.startsWith('.')) return this.classList.contains(part.slice(1));
      return this.tagName === part.toUpperCase();
    });
  }
  querySelectorAll(selector) {
    if (selector.startsWith(':scope > ')) {
      const childSelector = selector.slice(':scope > '.length);
      return this.children.filter(child => child.matches(childSelector));
    }
    const out = [];
    const walk = node => node.children.forEach(child => {
      if (child.matches(selector)) out.push(child);
      walk(child);
    });
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  cloneNode(deep) {
    const clone = new FixtureNode(this.tagName, this.className, this._text);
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

function currentUserWrapper(body, timestamp) {
  const wrapper = new FixtureNode('div',
    'NomiChatContainer_messageWrapper__fixture NomiChatContainer_user__fixture NomiChatContainer_userText__fixture');
  const bubble = wrapper.append(new FixtureNode('div', 'NomiChatContainer_bubble__fixture'));
  bubble.append(new FixtureNode('div', 'NomiChatContainer_timestamp__fixture', timestamp));
  const bodyContainer = bubble.append(new FixtureNode('div', 'NomiChatContainer_body__fixture'));
  bodyContainer.append(new FixtureNode('div', 'NomiChatContainer_bodyText__fixture', body));
  return wrapper;
}

function legacyAssistantWrapper(body) {
  const wrapper = new FixtureNode('div', 'NomiChatContainer_messageWrapper__legacy');
  const bubble = wrapper.append(new FixtureNode('div', 'e2sb8gt0'));
  bubble.append(new FixtureNode('div', 'e2sb8gt1', body));
  return wrapper;
}

function loadNomiListener(messages) {
  const dateGroup = new FixtureNode('div', 'date-group');
  messages.forEach(wrapper => dateGroup.append(wrapper));
  const log = new FixtureNode('div', 'chat-log');
  log.setAttribute = () => {};
  log.children.push(dateGroup);
  dateGroup.parentElement = log;
  let listener;
  const document = {
    title: 'Synthetic Nomi | Nomi.ai',
    querySelector(selector) {
      if (selector === '[role="log"]') return log;
      return null;
    },
    querySelectorAll() { return []; },
    getElementById() { return null; }
  };
  const context = vm.createContext({
    document,
    window: { location: { href: 'https://beta.nomi.ai/nomis/123/chat', pathname: '/nomis/123/chat' } },
    chrome: { runtime: { onMessage: { addListener(callback) { listener = callback; } } } },
    getComputedStyle() { return { backgroundImage: 'none' }; },
    Date
  });
  const source = fs.readFileSync(path.join(REPO_ROOT, 'nomi-scraper.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'nomi-scraper.js' });
  return listener;
}

async function extract(listener) {
  assert.equal(typeof listener, 'function');
  return new Promise(resolve => {
    assert.equal(listener({ command: 'EXTRACT_CONVERSATION' }, {}, resolve), true);
  });
}

function pdfText(bytes) {
  const raw = Buffer.from(bytes).toString('latin1');
  const parts = [];
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)) {
    try {
      const stream = zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1');
      for (const token of stream.matchAll(/<([0-9a-f]+)>\s*Tj/gi)) {
        parts.push(Buffer.from(token[1], 'hex').toString('latin1'));
      }
    } catch {}
  }
  return parts.join('\n');
}

test('current Nomi user layout captures owned body, not timestamp, through public formats and PDF', async () => {
  const raw = await extract(loadNomiListener([
    currentUserWrapper(ACTUAL_BODY, '10:15 PM'),
    legacyAssistantWrapper('First synthetic assistant response.'),
    currentUserWrapper(CLOCK_BODY, '10:16 PM'),
    legacyAssistantWrapper('A harmless synthetic assistant response.')
  ]));
  const bundle = loadClassicBundle([
    'pdf-lib.min.js', 'fontkit.min.js', 'export-themes.js', 'media-fetch.js', 'pdf-export.js',
    'html-safe.js', 'export-core.js', 'popup.js'
  ], { PDFLib, setTimeout, clearTimeout });
  const coreResult = evalInContext(bundle.context,
    `CinderACEExportCore.normalizeExportResult(${JSON.stringify(raw)})`);
  assert.equal(coreResult.ok, true, coreResult.error);
  const snapshot = evalInContext(bundle.context, `CinderACEExportCore.freezeExportSnapshot({
    tab: { id: 5, url: 'https://beta.nomi.ai/nomis/123/chat' },
    settings: { platform: 'nomi', format: 'markdown', names: { user: 'User', ai: 'Nomi' } }
  })`);
  assert.equal(snapshot.platform, 'nomi');
  const normalized = coreResult.data;
  assert.deepEqual(Array.from(normalized.messages, message => message.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(normalized.messages[0].content, ACTUAL_BODY);
  assert.equal(normalized.messages[0].timestamp, '10:15 PM');
  assert.equal(normalized.messages[2].content, CLOCK_BODY,
    'a legitimate clock-shaped user body remains body content');
  assert.equal(normalized.messages[2].timestamp, '10:16 PM');

  for (const format of ['markdown', 'html', 'json', 'jsonl', 'jsonl-clean', 'txt']) {
    const output = evalInContext(bundle.context,
      `formatConversation(${JSON.stringify(normalized)}, ${JSON.stringify(format)}, [], {
        platform: ${JSON.stringify(snapshot.platform)}, user: ${JSON.stringify(snapshot.names.user)},
        ai: ${JSON.stringify(snapshot.names.ai)}, threadName: ${JSON.stringify(snapshot.threadName)}
      })`);
    assert.match(String(output), /A harmless synthetic user message for export coverage\./,
      `${format} formatter retains actual user body`);
    assert.match(String(output), /9:41 PM/, `${format} formatter retains legitimate clock-shaped message text`);
    assert.doesNotMatch(String(output), /10:15 PM/, `${format} formatter does not substitute timestamp for user body`);
  }

  const pdfBytes = await evalInContext(bundle.context,
    `CinderACEPdfExport.generateConversationPdf({
      metadata: ${JSON.stringify(normalized.metadata)}, messages: ${JSON.stringify(normalized.messages)},
      names: { user: 'User', ai: 'Nomi' }, platform: 'nomi'
    }, { platform: 'nomi', includeImages: false })`);
  assert.equal(Buffer.from(pdfBytes).subarray(0, 5).toString('ascii'), '%PDF-');
  const renderedPdfText = pdfText(pdfBytes);
  assert.match(renderedPdfText, /A harmless synthetic user message for export coverage\./);
  assert.match(renderedPdfText, /9:41 PM/);
  assert.doesNotMatch(renderedPdfText, /10:15 PM/);
});

test('legacy Nomi hashed assistant content selectors remain compatible', async () => {
  const raw = await extract(loadNomiListener([legacyAssistantWrapper('Legacy-shaped reply remains intact.') ]));
  assert.equal(raw.data.messages.length, 1);
  assert.equal(raw.data.messages[0].role, 'assistant');
  assert.equal(raw.data.messages[0].content, 'Legacy-shaped reply remains intact.');
});
