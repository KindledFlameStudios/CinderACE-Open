'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const { REPO_ROOT, loadClassicBundle, evalInContext } = require('./helpers/load-classic.js');

class FixtureText {
  constructor(text) { this.nodeType = 3; this.textContent = String(text); }
}

class FixtureElement {
  constructor(tagName, attributes = {}, children = []) {
    this.tagName = String(tagName).toUpperCase();
    this.nodeType = 1;
    this.attributes = { ...attributes };
    this.children = children;
    this.childNodes = [...children];
    this.parentElement = null;
    this.className = this.attributes.class || '';
    this.classList = {
      contains: name => this.className.split(/\s+/).includes(name)
    };
    for (const child of children) {
      if (child instanceof FixtureElement) child.parentElement = this;
    }
    if (this.tagName === 'TEXTAREA') this.placeholder = this.attributes.placeholder || '';
    if (this.tagName === 'IMG') {
      this.alt = this.attributes.alt || '';
      this.src = this.attributes.src || '';
    }
  }

  get textContent() {
    return this.childNodes.map(child => child.textContent || '').join('');
  }

  getAttribute(name) { return this.attributes[name] ?? null; }

  matches(selector) {
    const selectors = selector.split(',').map(value => value.trim());
    return selectors.some(part => {
      if (part.startsWith('.')) return this.classList.contains(part.slice(1));
      if (part === 'img[alt]') return this.tagName === 'IMG' && this.getAttribute('alt') !== null;
      if (part === 'textarea[placeholder^="Message "]') {
        return this.tagName === 'TEXTAREA' && this.placeholder.startsWith('Message ');
      }
      const classPart = part.match(/^\[class\*="([^"]+)"\]$/);
      if (classPart) return this.className.includes(classPart[1]);
      const spanPart = part.match(/^span\[class\*="([^"]+)"\](?:\[title\])?$/);
      if (spanPart) return this.tagName === 'SPAN' && this.className.includes(spanPart[1]) &&
        (!part.endsWith('[title]') || this.getAttribute('title') !== null);
      return this.tagName === part.toUpperCase();
    });
  }

  querySelectorAll(selector) {
    const result = [];
    const visit = node => {
      for (const child of node.children || []) {
        if (!(child instanceof FixtureElement)) continue;
        if (child.matches(selector)) result.push(child);
        visit(child);
      }
    };
    visit(this);
    return result;
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function node(tagName, attributes, children = []) {
  return new FixtureElement(tagName, attributes, children);
}

function message(role, { avatarAlt, text = 'A neutral reply.' } = {}) {
  const user = role === 'user';
  const wrapper = node('div', { class: 'group relative max-w-3xl' });
  const layout = node('div', { class: user ? 'flex flex-row-reverse' : 'flex flex-row' });
  if (user) {
    layout.children.push(node('span', { class: 'character-gradient-avatar', title: 'Visitor' }));
    if (avatarAlt) layout.children.push(node('img', { alt: avatarAlt, src: 'https://fixture.invalid/avatar.png' }));
  } else if (avatarAlt) {
    layout.children.push(node('img', { alt: avatarAlt, src: 'https://fixture.invalid/avatar.png' }));
  }
  wrapper.children.push(layout);
  layout.parentElement = wrapper;
  const prose = node('div', { class: 'prose' }, [node('p', {}, [new FixtureText(text)])]);
  const activeSlide = node('div', { class: 'swiper-slide-active' }, [prose]);
  prose.parentElement = activeSlide;
  wrapper.children.push(activeSlide);
  activeSlide.parentElement = wrapper;
  return wrapper;
}

function makeChat({ children, pageTitle = 'Character.ai', placeholder } = {}) {
  const container = node('div', { id: 'chat-messages' }, children);
  let listener;
  const textarea = placeholder === undefined
    ? null : node('textarea', { placeholder: `Message ${placeholder}...` });
  const document = {
    title: pageTitle,
    getElementById(id) { return id === 'chat-messages' ? container : null; },
    querySelector(selector) {
      return selector === 'textarea[placeholder^="Message "]' ? textarea : null;
    }
  };
  const context = vm.createContext({
    document,
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    window: { location: { href: 'https://character.ai/chat/fixture-id', pathname: '/chat/fixture-id' } },
    chrome: { runtime: { onMessage: { addListener(callback) { listener = callback; } } } },
    setTimeout,
    Date
  });
  const source = fs.readFileSync(path.join(REPO_ROOT, 'characterai-scraper.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'characterai-scraper.js' });
  return { context, listener };
}

async function extractPublicResponse(fixture) {
  assert.equal(typeof fixture.listener, 'function', 'scraper should register its public message listener');
  return new Promise(resolve => {
    const keptOpen = fixture.listener({ command: 'EXTRACT_CONVERSATION' }, {}, resolve);
    assert.equal(keptOpen, true, 'public extraction keeps its response channel open');
  });
}

function formatThroughPopup(data, { threadName = '' } = {}) {
  const bundle = loadClassicBundle([
    'export-themes.js', 'html-safe.js', 'export-core.js', 'popup.js'
  ]);
  const normalized = evalInContext(bundle.context,
    `CinderACEExportCore.normalizeExportResult({ success: true, data: ${JSON.stringify(data)} })`);
  assert.equal(normalized.ok, true);
  const snapshot = evalInContext(bundle.context, `CinderACEExportCore.freezeExportSnapshot({
    tab: { id: 1, windowId: 1, url: 'https://character.ai/chat/fixture-id' },
    settings: { platform: 'characterai', format: 'markdown', threadName: ${JSON.stringify(threadName)}, names: { user: 'User', ai: 'Assistant' } }
  })`);
  const overrides = JSON.stringify({
    threadName: snapshot.threadName,
    platform: snapshot.platform,
    user: snapshot.names.user,
    ai: snapshot.names.ai,
    diaryMode: snapshot.toggles.diaryMode
  });
  const conversation = JSON.stringify(normalized.data);
  return {
    normalized: normalized.data,
    snapshot,
    markdown: evalInContext(bundle.context,
      `formatConversation(${conversation}, 'markdown', [], ${overrides})`),
    filename: evalInContext(bundle.context,
      `generateFilename(${conversation}, 'markdown', ${JSON.stringify({ threadName: snapshot.threadName })})`)
  };
}

test('EXTRACT_CONVERSATION derives metadata title from the assistant wrapper and reaches real formatter/filename APIs', async () => {
  const fixture = makeChat({
    // Put a conflicting user avatar alt first in DOM order. Only the
    // assistant wrapper's Mario name may become the derived conversation title.
    children: [
      message('user', { avatarAlt: 'Visitor' }),
      message('assistant', { avatarAlt: 'Mario' })
    ]
  });
  const response = await extractPublicResponse(fixture);
  assert.equal(response.success, true);
  const result = formatThroughPopup(response.data);

  assert.equal(result.normalized.character, 'Mario');
  assert.equal(result.normalized.metadata.platform, 'characterai');
  assert.equal(result.normalized.metadata.date, result.normalized.exportedAt);
  assert.equal(result.normalized.metadata.title, 'Mario');
  assert.equal(result.normalized.character, 'Mario');
  assert.equal(result.normalized.metadata.capturedTitle, 'Mario');
  assert.equal(result.normalized.metadata.capturedTitleSource, 'derived-character-name');
  assert.match(result.markdown, /^# Mario\r?\n/);
  assert.match(result.filename, new RegExp(`^Mario_\\d{4}-\\d{2}-\\d{2}\\.md$`));
});

test('missing specific name keeps generic Character out of title and filename metadata', async () => {
  const fixture = makeChat({ children: [message('assistant')] });
  const response = await extractPublicResponse(fixture);
  assert.equal(response.success, true);
  const result = formatThroughPopup(response.data);

  assert.equal(result.normalized.character, 'Character', 'legacy top-level field keeps its generic fallback');
  assert.equal(Object.hasOwn(result.normalized.metadata, 'title'), false);
  assert.equal(result.normalized.metadata.capturedTitle, null);
  assert.equal(result.normalized.metadata.capturedTitleSource, null);
  assert.match(result.markdown, /^# Untitled Conversation\r?\n/);
  assert.match(result.filename, new RegExp(`^conversation_\\d{4}-\\d{2}-\\d{2}\\.md$`));
});

test('a specifically detected character named Character remains valid title metadata', async () => {
  const fixture = makeChat({ children: [message('assistant', { avatarAlt: 'Character' })] });
  const response = await extractPublicResponse(fixture);
  assert.equal(response.success, true);
  const result = formatThroughPopup(response.data);

  assert.equal(result.normalized.metadata.title, 'Character');
  assert.equal(result.normalized.metadata.capturedTitle, 'Character');
  assert.equal(result.normalized.metadata.capturedTitleSource, 'derived-character-name');
  assert.match(result.markdown, /^# Character\r?\n/);
  assert.match(result.filename, new RegExp(`^Character_\\d{4}-\\d{2}-\\d{2}\\.md$`));
});

test('known placeholder fallback is usable, while a frozen custom thread name wins output title and filename', async () => {
  const fixture = makeChat({
    children: [message('assistant')],
    placeholder: 'Luigi',
    pageTitle: 'Character.ai'
  });
  const response = await extractPublicResponse(fixture);
  assert.equal(response.success, true);
  const result = formatThroughPopup(response.data, { threadName: 'Custom Export Name' });

  assert.equal(result.normalized.metadata.title, 'Luigi');
  assert.equal(result.normalized.metadata.capturedTitleSource, 'derived-character-name');
  assert.equal(result.snapshot.threadName, 'Custom Export Name');
  assert.equal(Object.isFrozen(result.snapshot), true);
  assert.match(result.markdown, /^# Custom Export Name\r?\n/);
  assert.match(result.filename, new RegExp(`^Custom_Export_Name_\\d{4}-\\d{2}-\\d{2}\\.md$`));
  assert.equal(result.normalized.metadata.capturedTitle, 'Luigi',
    'captured-source provenance stays tied to the detected character, not the custom output title');
});
