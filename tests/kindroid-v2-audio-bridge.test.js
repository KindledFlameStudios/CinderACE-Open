'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const bridge = require('../kindroid-audio-bridge.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const BRIDGE_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'kindroid-audio-bridge.js'), 'utf8');
const PAGE_URL = 'https://kindroid.ai/v2/chat/synthetic-chat';
const MESSAGE_SUFFIX = 'fixture-message-A';
const MESSAGE_ID = `v2-msg-${MESSAGE_SUFFIX}`;

class FakeElement {
  constructor(tagName, classNames = []) {
    this.tagName = tagName.toUpperCase();
    this.classList = classNames;
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.isConnected = true;
    this.id = '';
  }

  add(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  attr(name, value = '') {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
    return this;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  contains(node) {
    for (let current = node; current; current = current.parentElement) {
      if (current === this) return true;
    }
    return false;
  }

  querySelectorAll(selector) {
    const found = [];
    const matches = element => {
      if (selector === 'article') return element.tagName === 'ARTICLE';
      if (selector === '[data-voice-note]') return element.hasAttribute('data-voice-note');
      if (selector === '[class]') return element.classList.length > 0;
      return false;
    };
    const visit = parent => {
      for (const child of parent.children) {
        if (matches(child)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
}

function makeFixture({
  rowId = MESSAGE_ID,
  articleId = null,
  messageProps = { messageId: MESSAGE_SUFFIX, audioUrl: '/voice/synthetic.mp3' },
  articleProps = null,
  rowProps = null,
  noteProps = null,
  fiberMode = 'normal',
  voiceValue = 'true'
} = {}) {
  const main = new FakeElement('main', ['chat-shell_main__fixture']);
  main.attr('role', 'main');
  const scroller = main.add(new FakeElement('section', ['v2-chat-screen_scroller__fixture']));
  const list = scroller.add(new FakeElement('div', ['v2-chat-screen_scroll-content__fixture']));
  const row = list.add(new FakeElement('div', ['v2-chat-screen_item-wrap__fixture']));
  row.attr('id', rowId);
  const article = row.add(new FakeElement('article', ['chat-bubble-v2_row__fixture']));
  article.attr('data-chat-message', '');
  if (articleId !== null) article.attr('id', articleId);
  const note = article.add(new FakeElement('div', ['chat-voice-player-v2_row__fixture']));
  note.attr('data-voice-note', voiceValue);

  const root = { tag: 3, return: null, stateNode: { current: null } };
  root.stateNode.current = root;
  const fibers = {
    root,
    main: { tag: 5, return: root },
    scroller: { tag: 5 },
    list: { tag: 5 },
    row: { tag: 5 },
    article: { tag: 5 },
    note: { tag: 5 }
  };
  const chain = [fibers.root, fibers.main, fibers.scroller, fibers.list, fibers.row, fibers.article, fibers.note];
  for (let index = 1; index < chain.length; index++) {
    const parent = chain[index - 1];
    const child = chain[index];
    child.return = parent;
    parent.child = child;
  }
  fibers.note.memoizedProps = messageProps;
  if (articleProps !== null) fibers.article.memoizedProps = articleProps;
  if (rowProps !== null) fibers.row.memoizedProps = rowProps;
  if (noteProps !== null) fibers.note.memoizedProps = noteProps;

  if (fiberMode === 'sibling-member') {
    const parent = fibers.article;
    const sibling = { tag: 5, return: parent };
    sibling.sibling = fibers.note;
    parent.child = sibling;
    fibers.note.sibling = null;
  } else if (fiberMode === 'missing-child-membership') {
    fibers.article.child = null;
  } else if (fiberMode === 'stale-root') {
    root.stateNode.current = { tag: 3, return: null };
  } else if (fiberMode === 'missing-root-current') {
    delete root.stateNode.current;
  } else if (fiberMode === 'return-cycle') {
    fibers.note.return = fibers.article;
    fibers.article.return = fibers.note;
    fibers.note.child = fibers.article;
    fibers.article.child = fibers.note;
  } else if (fiberMode === 'bounded-cap') {
    let parent = fibers.article;
    let child = fibers.note;
    for (let index = 0; index < 130; index++) {
      const intermediate = { tag: 5, return: parent };
      parent.child = intermediate;
      intermediate.child = child;
      child.return = intermediate;
      parent = intermediate;
    }
  }

  const reactKey = '__reactFiber$fixture-internal-key';
  Object.defineProperty(note, reactKey, { value: fibers.note, enumerable: false, configurable: true });
  const document = {
    querySelectorAll(selector) {
      return selector === '[role="main"]' ? [main] : [];
    }
  };
  main.querySelectorAll = selector => selector === 'section' ? [scroller] : [];

  const windowObject = {};
  windowObject.top = windowObject;
  const context = {
    document,
    window: windowObject,
    location: { href: PAGE_URL, origin: 'https://kindroid.ai', pathname: '/v2/chat/synthetic-chat' },
    URL,
    Set,
    Map,
    Array,
    Object,
    String,
    Promise,
    module: { exports: {} },
    exports: {}
  };
  vm.runInNewContext(BRIDGE_SOURCE, context, { filename: 'kindroid-audio-bridge.js' });
  return { context, main, scroller, list, row, article, note, fibers };
}

function captureMainResult(fixture, ids = [MESSAGE_ID]) {
  return fixture.context.cinderACEKindroidV2MainAudioSources(PAGE_URL, ids);
}

function brokerChrome({ tabUrl = PAGE_URL, executionRecords, frameId = 0, documentId = 'doc-1' } = {}) {
  const executeCalls = [];
  return {
    executeCalls,
    api: {
      runtime: { id: 'extension-id' },
      tabs: { async get() { return { id: 7, url: tabUrl }; } },
      scripting: {
        async executeScript(args) {
          executeCalls.push(args);
          return executionRecords || [{ frameId, documentId, result: {
            ok: true,
            status: 'complete',
            records: [{ id: MESSAGE_ID, status: 'source-found', raw: '/voice/synthetic.mp3' }]
          } }];
        }
      }
    }
  };
}

function validSender(overrides = {}) {
  return {
    id: 'extension-id',
    tab: { id: 7 },
    frameId: 0,
    documentId: 'doc-1',
    url: PAGE_URL,
    ...overrides
  };
}

test('V2 source ownership uses item-wrap ID before article ID and accepts a committed sibling-owned row', () => {
  const fixture = makeFixture({ articleId: 'v2-msg-wrong-article', fiberMode: 'sibling-member' });
  const result = captureMainResult(fixture);
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.records)), [
    { id: MESSAGE_ID, status: 'source-found', raw: '/voice/synthetic.mp3' }
  ]);
});

test('article ID is the fallback only when item-wrap has no ID', () => {
  const fixture = makeFixture({ rowId: '', articleId: MESSAGE_ID });
  const result = captureMainResult(fixture);
  assert.equal(result.ok, true);
  assert.equal(result.records[0].status, 'source-found');
});

test('only a direct own messageId/audioUrl memoized-props object is accepted', () => {
  const nestedOnly = makeFixture({
    messageProps: { message: { id: MESSAGE_SUFFIX, audioUrl: '/voice/nested.mp3' } }
  });
  assert.equal(captureMainResult(nestedOnly).records[0].status, 'source-missing');

  const idOnly = makeFixture({ messageProps: { messageId: MESSAGE_SUFFIX } });
  assert.equal(captureMainResult(idOnly).records[0].status, 'source-invalid');

  const inherited = Object.create({ messageId: MESSAGE_SUFFIX, audioUrl: '/voice/inherited.mp3' });
  const inheritedFixture = makeFixture({ messageProps: inherited });
  assert.equal(captureMainResult(inheritedFixture).records[0].status, 'source-missing');
});

test('current HostRoot and bounded child/sibling ownership are required', () => {
  const valid = makeFixture();
  assert.equal(captureMainResult(valid).records[0].status, 'source-found');

  const missingMembership = makeFixture({ fiberMode: 'missing-child-membership' });
  assert.equal(captureMainResult(missingMembership).records[0].status, 'committed-owner-unverified');

  const stale = makeFixture({ fiberMode: 'stale-root' });
  assert.equal(captureMainResult(stale).records[0].status, 'committed-root-stale');

  const missingCurrent = makeFixture({ fiberMode: 'missing-root-current' });
  assert.equal(captureMainResult(missingCurrent).records[0].status, 'committed-root-stale');

  const cycle = makeFixture({ fiberMode: 'return-cycle' });
  assert.equal(captureMainResult(cycle).records[0].status, 'committed-owner-unverified');

  const bounded = makeFixture({ fiberMode: 'bounded-cap' });
  assert.equal(captureMainResult(bounded).records[0].status, 'committed-owner-unverified');
});

test('own accessors are skipped without executing getters and conflicting matches are rejected', () => {
  let getterCalls = 0;
  const memoizedProps = { messageId: MESSAGE_SUFFIX };
  Object.defineProperty(memoizedProps, 'audioUrl', {
    get() { getterCalls++; return '/voice/getter.mp3'; }
  });
  const accessor = makeFixture({ messageProps: memoizedProps });
  assert.equal(captureMainResult(accessor).records[0].status, 'source-accessor');
  assert.equal(getterCalls, 0);

  const conflicting = makeFixture({
    messageProps: { messageId: MESSAGE_SUFFIX, audioUrl: '/voice/one.mp3' },
    articleProps: { messageId: MESSAGE_SUFFIX, audioUrl: '/voice/two.mp3' }
  });
  assert.equal(captureMainResult(conflicting).records[0].status, 'source-ambiguous');
});

test('normalizer accepts the grounded storage forms and rejects unsafe URL variants', () => {
  assert.equal(bridge.cinderACEKindroidNormalizeAudioUrl('/voice/clip.mp3'),
    'https://storage.kindroid.ai/voice/clip.mp3');
  assert.equal(bridge.cinderACEKindroidNormalizeAudioUrl('voice/clip.mp3'),
    'https://storage.kindroid.ai/voice/clip.mp3');
  assert.equal(bridge.cinderACEKindroidNormalizeAudioUrl('https://storage.kindroid.ai/voice/clip.mp3'),
    'https://storage.kindroid.ai/voice/clip.mp3');
  assert.equal(bridge.cinderACEKindroidNormalizeAudioUrl('/voice/clip'),
    'https://storage.kindroid.ai/voice/clip');
  assert.equal(bridge.cinderACEKindroidNormalizeAudioUrl('https://storage.kindroid.ai/voice/clip'),
    'https://storage.kindroid.ai/voice/clip');
  assert.equal(bridge.cinderACEKindroidNormalizeAudioUrl('/voice/clip.wav'),
    'https://storage.kindroid.ai/voice/clip.wav');
  assert.equal(bridge.cinderACEKindroidNormalizeAudioUrl('https://storage.kindroid.ai/voice/clip.wav'),
    'https://storage.kindroid.ai/voice/clip.wav');
  for (const url of [
    '//storage.kindroid.ai/voice/clip.mp3',
    'http://storage.kindroid.ai/voice/clip.mp3',
    'https://evil.example/voice/clip.mp3',
    'https://user:pass@storage.kindroid.ai/voice/clip.mp3',
    '/voice/../private/clip.mp3',
    '/voice/%2fprivate/clip.mp3',
    '/voice\\private\\clip.mp3',
    '/voice/clip.mp3#fragment',
    '/voice/clip.mp3\u0001',
    `/${'x'.repeat(8200)}.mp3`
  ]) assert.equal(bridge.cinderACEKindroidNormalizeAudioUrl(url), null, url);
});

test('broker rejects wrong origin, frame, frozen source, and expected document', async () => {
  const api = brokerChrome();
  assert.equal((await bridge.handleCinderACEKindroidV2AudioSources(
    { frozenHref: PAGE_URL, ids: [MESSAGE_ID] }, validSender({ id: 'other-extension' }), api.api
  )).status, 'sender-invalid');
  assert.equal((await bridge.handleCinderACEKindroidV2AudioSources(
    { frozenHref: PAGE_URL, ids: [MESSAGE_ID] }, validSender({ frameId: 3 }), api.api
  )).status, 'sender-invalid');
  assert.equal((await bridge.handleCinderACEKindroidV2AudioSources(
    { frozenHref: PAGE_URL, ids: [MESSAGE_ID] }, validSender({ url: 'https://evil.example/v2/chat/x' }), api.api
  )).status, 'source-mismatch');
  assert.equal((await bridge.handleCinderACEKindroidV2AudioSources(
    { frozenHref: PAGE_URL, ids: [MESSAGE_ID] }, validSender({ url: PAGE_URL + '?changed=1' }), api.api
  )).status, 'source-mismatch');
  assert.equal((await bridge.handleCinderACEKindroidV2AudioSources(
    { frozenHref: PAGE_URL, ids: [MESSAGE_ID], expected: [{ id: MESSAGE_ID, url: 'https://storage.kindroid.ai/voice/clip.mp3' }], expectedDocumentId: 'doc-old' },
    validSender(), api.api
  )).status, 'document-mismatch');
});

test('broker targets only the verified top-frame document and returns normalized sources', async () => {
  const api = brokerChrome();
  const response = await bridge.handleCinderACEKindroidV2AudioSources(
    { frozenHref: PAGE_URL, ids: [MESSAGE_ID] }, validSender(), api.api
  );
  assert.deepEqual(JSON.parse(JSON.stringify(response)), {
    success: true,
    status: 'complete',
    sourceDocumentId: 'doc-1',
    records: [{ id: MESSAGE_ID, status: 'ready', url: 'https://storage.kindroid.ai/voice/synthetic.mp3' }]
  });
  assert.deepEqual(api.executeCalls[0].target, { tabId: 7, documentIds: ['doc-1'] });
  assert.equal(api.executeCalls[0].world, 'MAIN');
  assert.equal(api.executeCalls[0].func, bridge.cinderACEKindroidV2MainAudioSources);
});

test('broker hides raw source URLs in verified mode and rejects wrong execution frame/document', async () => {
  const expectedUrl = 'https://storage.kindroid.ai/voice/synthetic.mp3';
  const expected = [{ id: MESSAGE_ID, url: expectedUrl }];
  const matchingExecution = [{ frameId: 0, documentId: 'doc-1', result: {
    ok: true, status: 'complete', records: [{ id: MESSAGE_ID, status: 'source-found', raw: '/voice/synthetic.mp3' }]
  } }];
  const verifiedApi = brokerChrome({ executionRecords: matchingExecution });
  const verified = await bridge.handleCinderACEKindroidV2AudioSources(
    { frozenHref: PAGE_URL, ids: [MESSAGE_ID], expected, expectedDocumentId: 'doc-1' }, validSender(), verifiedApi.api
  );
  assert.deepEqual(JSON.parse(JSON.stringify(verified)), {
    success: true, status: 'complete', sourceDocumentId: 'doc-1', records: [{ id: MESSAGE_ID, status: 'ready' }]
  });
  assert.equal(JSON.stringify(verified).includes('synthetic.mp3'), false);

  for (const executionRecords of [
    [{ frameId: 1, documentId: 'doc-1', result: { ok: true, records: [] } }],
    [{ frameId: 0, documentId: 'doc-other', result: { ok: true, records: [] } }]
  ]) {
    const api = brokerChrome({ executionRecords });
    const result = await bridge.handleCinderACEKindroidV2AudioSources(
      { frozenHref: PAGE_URL, ids: [MESSAGE_ID] }, validSender(), api.api
    );
    assert.equal(result.success, false);
  }
});
