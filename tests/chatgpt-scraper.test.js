'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  COLLECTION_LIMITS,
  MAX_IDENTIFIER_BYTES,
  SCRAPER,
  boundIdentifier,
  buildConflictReport,
  collectVirtualizedTurns,
  discoverActiveConversationSurface,
  mergeMountedWindow,
  parseTurnOrder,
  sortCollectedTurns
} = require('../chatgpt-scraper.js');

function record(id, order, content, extras) {
  const value = {
    key: id === null ? null : `message:${id}`,
    order,
    role: Number.isFinite(order) ? (order % 2 === 0 ? 'user' : 'assistant') : '',
    content,
    thinking: null,
    images: []
  };
  return Object.assign(value, extras || {});
}

function fastLimits(overrides) {
  return Object.assign({
    maxIterations: 30,
    maxDurationMs: 5000,
    settleMs: 1,
    hydrationPollMs: 1,
    hydrationMinSettleMs: 1,
    boundaryQuietMs: 0,
    oldestBoundaryQuietMs: 0,
    hydrationStablePasses: 2,
    maxHydrationRetries: 5,
    maxHydrationSettleMs: 30
  }, overrides || {});
}

function makeBoundaryAdapter(snapshotWindow, options) {
  const settings = options || {};
  let now = 0;
  let restored = false;
  let restoreCalls = 0;
  return {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => ({ top: 0, maxTop: 0, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 0, atBottom: true }),
    restoreOriginalState: async () => {
      restoreCalls++;
      restored = true;
      return settings.restoration || {
        restored: true,
        verified: true,
        method: 'bottom-anchor',
        originalTop: 0,
        finalTop: 0,
        finalMaxTop: 0
      };
    },
    snapshotWindow,
    wasRestored: () => restored,
    restoreCalls: () => restoreCalls,
    currentTime: () => now
  };
}

function mergeOnce(records) {
  const collected = new Map();
  const warnings = new Set();
  mergeMountedWindow(collected, records, warnings);
  return { collected, warnings };
}

class FixtureNode {
  constructor(tagName, attributes, text, children) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.attributes = Object.assign({}, attributes || {});
    this._text = text || '';
    this.children = [];
    this.parentElement = null;
    this._insertedText = '';
    for (const child of children || []) this.appendChild(child);
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  get className() {
    return this.attributes.class || '';
  }

  get id() {
    return this.attributes.id || '';
  }

  get textContent() {
    return this._text + this.children.map(child => child.textContent).join('') + this._insertedText;
  }

  set textContent(value) {
    this._text = String(value || '');
    this.children = [];
  }

  getAttribute(name) {
    return this.attributes[name] ?? null;
  }

  matches(selector) {
    return selector.split(',').some(part => this.matchesSimpleSelector(part.trim()));
  }

  matchesSimpleSelector(selector) {
    if (!selector || selector.startsWith(':scope')) return false;
    const attributeMatches = Array.from(selector.matchAll(/\[([^\]=~*^]+)(?:([*^]?=)["']?([^\]"']*)["']?)?\]/g));
    const tag = selector.match(/^([a-zA-Z][a-zA-Z0-9-]*)/)?.[1];
    if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    const classes = Array.from(selector.matchAll(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g), match => match[1]);
    const ownClasses = new Set(this.className.split(/\s+/).filter(Boolean));
    if (classes.some(className => !ownClasses.has(className))) return false;
    for (const [, name, operator, expected] of attributeMatches) {
      const actual = this.getAttribute(name);
      if (actual === null) return false;
      if (!operator) continue;
      if (operator === '=' && actual !== expected) return false;
      if (operator === '*=' && !actual.includes(expected)) return false;
      if (operator === '^=' && !actual.startsWith(expected)) return false;
    }
    if (!tag && attributeMatches.length === 0 && classes.length === 0) {
      return this.tagName.toLowerCase() === selector.toLowerCase();
    }
    return true;
  }

  querySelectorAll(selector) {
    const matches = [];
    const visit = node => {
      for (const child of node.children) {
        if (child.matches(selector)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  cloneNode(deep) {
    const clone = new FixtureNode(this.tagName, this.attributes, this._text);
    clone._insertedText = this._insertedText;
    if (deep) for (const child of this.children) clone.appendChild(child.cloneNode(true));
    return clone;
  }

  insertAdjacentText(position, text) {
    this._insertedText += String(text || '');
  }

  replaceWith(text) {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    const replacement = new FixtureNode('span', {}, String(text));
    replacement.parentElement = parent;
    parent.children.splice(parent.children.indexOf(this), 1, replacement);
    this.parentElement = null;
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
  }

  contains(node) {
    return this === node || this.children.some(child => child.contains(node));
  }

  getBoundingClientRect() {
    return this.rect || { top: 0, bottom: 100 };
  }
}

function makeScrollFixture({ top, anchorTop, replacementTop, replacementAnchorTop, stayAtTop }) {
  const body = {};
  const documentElement = {};
  const documentFixture = {
    body,
    documentElement,
    scrollingElement: null,
    querySelectorAll: () => [turn]
  };
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  });
  turn.matches = () => false;
  turn.querySelector = () => null;
  turn.querySelectorAll = () => [];
  turn.rect = { top: anchorTop, bottom: anchorTop + 100 };
  const makeContainer = (initialTop, rectTop) => {
    const container = {
      isConnected: true,
      ownerDocument: documentFixture,
      parentElement: body,
      children: [],
      scrollTop: initialTop,
      scrollHeight: 1000,
      clientHeight: 500,
      contains: node => node === turn,
      querySelectorAll: () => [turn],
      scrollTo: ({ top: requestedTop }) => {
        if (!stayAtTop) container.scrollTop = requestedTop;
      }
    };
    container.rectTop = rectTop;
    return container;
  };
  const initial = makeContainer(top, anchorTop);
  const replacement = makeContainer(replacementTop, replacementAnchorTop);
  turn.parentElement = initial;
  initial.children = [turn];
  replacement.children = [turn];
  documentFixture.scrollingElement = initial;
  return {
    document: documentFixture,
    turn,
    initial,
    replacement,
    replace() {
      initial.isConnected = false;
      initial.children = [];
      turn.parentElement = replacement;
      turn.rect = { top: replacementAnchorTop, bottom: replacementAnchorTop + 100 };
      documentFixture.scrollingElement = replacement;
    }
  };
}

function makeSurfaceFixture(surfaces, scrollingElement) {
  const body = new FixtureNode('body', {}, '', surfaces);
  const documentFixture = {
    body,
    documentElement: body,
    scrollingElement: scrollingElement || surfaces[0] || body,
    title: 'Fixture - ChatGPT',
    querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); }
  };
  for (const surface of surfaces) {
    surface.ownerDocument = documentFixture;
    surface.isConnected = true;
    surface.scrollTop = 0;
    surface.scrollHeight = surface.scrollHeight || 1000;
    surface.clientHeight = surface.clientHeight || 500;
    surface.scrollTo = ({ top }) => { surface.scrollTop = top; };
  }
  return { body, document: documentFixture };
}

test('collects fresh virtualized windows in stable conversation order', async () => {
  let top = 1000;
  let restored = false;
  let now = 0;

  function windowForTop() {
    if (top >= 750) return [record('3', 3, 'third'), record('4', 4, 'fourth'), record('5', 5, 'fifth')];
    if (top >= 250) return [record('2', 2, 'second'), record('3', 3, 'third'), record('4', 4, 'fourth')];
    return [record('1', 1, 'first'), record('2', 2, 'second'), record('3', 3, 'third')];
  }

  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => ({ top, maxTop: 1000, clientHeight: 500 }),
    writeScrollTop: requested => { top = requested; },
    captureOriginalState: () => ({ top: 1000, atBottom: true, anchorKey: 'message:5', anchorViewportTop: 0 }),
    restoreOriginalState: async () => {
      top = 1000;
      restored = true;
      return { restored: true, verified: true, method: 'bottom-anchor', originalTop: 1000, finalTop: 1000, finalMaxTop: 1000 };
    },
    snapshotWindow: () => ({ records: windowForTop(), truncated: false }),
    wasRestored: () => restored
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxScrollStepPx: 400 }));

  assert.deepEqual(result.records.map(item => item.content), [
    'first', 'second', 'third', 'fourth', 'fifth'
  ]);
  assert.equal(result.coverage.covered, 5);
  assert.equal(result.coverage.total, 5);
  assert.equal(result.coverage.topReached, true);
  assert.equal(result.coverage.bottomReached, true);
  assert.equal(result.coverage.complete, true);
  assert.equal(result.coverage.restoration.restored, true);
  assert.equal(adapter.wasRestored(), true);
  assert.deepEqual(result.warnings, []);
});

test('uses a captured mounted window to cross a long virtualized turn without timing out', async () => {
  let top = 20000;
  let now = 0;
  const writes = [];
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => ({ top, maxTop: 20000, clientHeight: 1173 }),
    writeScrollTop: requested => { top = requested; writes.push(requested); },
    suggestVerifiedScrollStep: () => 10000,
    captureOriginalState: () => ({ top: 20000, atBottom: true }),
    restoreOriginalState: async () => {
      top = 20000;
      return { restored: true, verified: true, method: 'bottom-anchor', finalTop: 20000, finalMaxTop: 20000 };
    },
    snapshotWindow: () => ({
      records: top >= 15000 ? [record('new', 3, 'newest')]
        : top >= 5000 ? [record('mid', 2, 'middle')]
          : [record('old', 1, 'oldest')],
      truncated: false,
      membershipEstablished: true
    })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxScrollStepPx: 20000 }));

  assert.deepEqual(result.records.map(item => item.content), ['oldest', 'middle', 'newest']);
  assert.equal(result.coverage.topReached, true);
  assert.equal(result.coverage.bottomReached, true);
  assert.equal(result.coverage.complete, true);
  assert.ok(writes.includes(0) && writes.includes(20000));
  assert.ok(result.coverage.iterations < 15);
});

test('re-verifies the starting newest turn after the scroll range collapses on return', async () => {
  let top = 1000;
  let maxTop = 1000;
  let now = 0;
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => ({ top, maxTop, clientHeight: 500 }),
    writeScrollTop: requested => {
      if (requested >= 1000 && maxTop === 1000 && top < 1000) {
        maxTop = 500;
        top = 500;
      } else {
        top = Math.min(requested, maxTop);
      }
    },
    captureOriginalState: () => ({ top: 1000, atBottom: true, anchorKey: 'turn:new' }),
    restoreOriginalState: async () => ({
      restored: true, verified: true, method: 'bottom-anchor', finalTop: maxTop, finalMaxTop: maxTop
    }),
    snapshotWindow: () => ({
      records: [top <= 0
        ? record(null, 1, 'oldest', { key: 'turn:old#user:0', role: 'user' })
        : record('new-message', 2, 'newest', { captureTurnKey: 'turn:new', role: 'assistant' })],
      truncated: false,
      membershipEstablished: true
    })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxScrollStepPx: 400 }));

  assert.equal(result.coverage.topReached, true);
  assert.equal(result.coverage.bottomReached, true);
  assert.equal(result.coverage.boundaryProofInvalidated, false);
  assert.deepEqual(result.records.map(item => item.content), ['oldest', 'newest']);
});

test('waits at a temporary oldest edge for delayed history before reversing', async () => {
  let now = 0;
  let rawTop = 0;
  let range = 1000;
  let edgeAt = null;
  let historyLoaded = false;
  const adapter = {
    now: () => now,
    wait: async ms => {
      now += ms;
      if (!historyLoaded && edgeAt !== null && now - edgeAt >= 700) {
        historyLoaded = true;
        range = 2000;
      }
    },
    readScrollState: () => ({ top: rawTop + range, maxTop: range, clientHeight: 500 }),
    writeScrollTop: top => {
      rawTop = top - range;
      if (rawTop === -1000 && edgeAt === null) edgeAt = now;
    },
    captureOriginalState: () => ({ top: 1000, atBottom: true }),
    restoreOriginalState: async () => ({
      restored: true, verified: true, method: 'bottom-anchor', finalTop: range, finalMaxTop: range
    }),
    snapshotWindow: () => ({
      records: rawTop < -1000
        ? [record('old', 1, 'delayed oldest'), record('middle', 2, 'middle')]
        : [record('middle', 2, 'middle'), record('new', 3, 'newest')],
      truncated: false,
      membershipEstablished: true
    })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    boundaryQuietMs: 1500, maxDurationMs: 10000, maxIterations: 60
  }));
  assert.equal(historyLoaded, true, 'must not reverse before delayed history arrives');
  assert.deepEqual(result.records.map(item => item.content), ['delayed oldest', 'middle', 'newest']);
  assert.equal(result.coverage.complete, true);
});

test('continues through repeated history batches including a five-second quiet edge', async () => {
  let now = 0;
  let rawTop = 0;
  let range = 1000;
  let edgeAt = null;
  let batches = 0;
  let reversedAt = null;
  const delays = [2000, 5000, 2000];
  const writes = [];
  const adapter = {
    now: () => now,
    wait: async ms => {
      now += ms;
      if (edgeAt !== null && batches < delays.length && now - edgeAt >= delays[batches]) {
        batches++;
        range += 1000;
        edgeAt = null;
      }
    },
    readScrollState: () => ({ top: rawTop + range, maxTop: range, clientHeight: 500 }),
    writeScrollTop: top => {
      const requested = top - range;
      if (requested > rawTop && reversedAt === null) reversedAt = now;
      rawTop = requested;
      writes.push(rawTop);
      if (top === 0 && edgeAt === null) edgeAt = now;
    },
    captureOriginalState: () => ({ top: range, atBottom: true }),
    restoreOriginalState: async () => ({
      restored: true, verified: true, method: 'bottom-anchor', finalTop: range, finalMaxTop: range
    }),
    snapshotWindow: () => ({
      records: Array.from({ length: batches + 1 }, (_, index) =>
        record(`batch-${batches - index}`, 4 - batches + index, `history ${batches - index}`)),
      truncated: false, membershipEstablished: true
    })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    boundaryQuietMs: 1500, oldestBoundaryQuietMs: 8000,
    maxDurationMs: 30000, maxIterations: 150
  }));
  assert.equal(batches, 3, 'must wait for every delayed batch before reversing');
  assert.ok(writes.includes(-4000), 'must reach the expanded oldest edge');
  assert.ok(reversedAt >= 17000, 'each history batch restarts the oldest-edge wait');
  assert.deepEqual(result.records.map(item => item.content), ['history 3', 'history 2', 'history 1', 'history 0']);
  assert.equal(result.coverage.complete, true);
  assert.ok(result.coverage.elapsedMs < 22000, 'the newest edge must retain its shorter wait');
});

test('continues loading older batches when ChatGPT pins the viewport to an expanding oldest edge', async () => {
  let now = 0, rawTop = 0, range = 8673, edgeAt = null, batches = 0, reversedAt = null;
  const ranges = [19132, 28270, 64895];
  const delays = [3000, 4000, 5000];
  const writes = [];
  const adapter = {
    now: () => now,
    wait: async ms => {
      now += ms;
      if (edgeAt !== null && batches < ranges.length && now - edgeAt >= delays[batches]) {
        range = ranges[batches++];
        rawTop = -range; // Live report: normalized top stays 0 while rawTop advances.
        edgeAt = now;
      }
    },
    readScrollState: () => ({ top: rawTop + range, maxTop: range, rawTop, clientHeight: 1173 }),
    writeScrollTop: top => {
      const requestedRaw = top - range;
      if (requestedRaw > rawTop && reversedAt === null) reversedAt = now;
      rawTop = requestedRaw;
      writes.push(rawTop);
      if (top === 0 && edgeAt === null) edgeAt = now;
    },
    suggestVerifiedScrollStep: () => 20000,
    captureOriginalState: () => ({ top: range, atBottom: true }),
    restoreOriginalState: async () => ({
      restored: true, verified: true, method: 'bottom-anchor', finalTop: range, finalMaxTop: range
    }),
    snapshotWindow: () => ({
      records: Array.from({ length: (batches + 1) * 10 }, (_, index) =>
        record(`history-${40 - (batches + 1) * 10 + index}`, 40 - (batches + 1) * 10 + index,
          `history ${40 - (batches + 1) * 10 + index}`)),
      truncated: false, membershipEstablished: true
    })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxScrollStepPx: 20000, maxIterations: 150, maxDurationMs: 30000,
    oldestBoundaryQuietMs: 8000, boundaryQuietMs: 1500
  }));
  assert.equal(batches, 3, 'every batch must be captured before reversing');
  assert.equal(result.records.length, 40);
  assert.equal(result.records[0].content, 'history 0');
  assert.equal(result.records.at(-1).content, 'history 39');
  assert.ok(reversedAt >= 20000, 'restart the full oldest-edge quiet period after the last batch');
  assert.equal(writes[0], -8673);
  assert.equal(result.coverage.complete, true);
  assert.equal(result.coverage.boundaryProofInvalidated, false);
});

test('waits for an unsettled batch pinned to an expanding oldest edge before seeking further history', async () => {
  let now = 0, top = 400, range = 28206, edgeAt = null, batch = 0, batchReads = 0;
  let reversedAt = null, lastBatchAt = null;
  const adapter = {
    now: () => now,
    wait: async ms => {
      now += ms;
      if (edgeAt !== null && batch < 2 && now - edgeAt >= (batch === 0 ? 1000 : 5000)) {
        range = batch === 0 ? 64831 : 85000;
        batch++;
        batchReads = 0;
        lastBatchAt = edgeAt = now;
      }
    },
    readScrollState: () => ({ top, maxTop: range, rawTop: top - range, clientHeight: 1173 }),
    writeScrollTop: requested => {
      if (requested > top && reversedAt === null) reversedAt = now;
      top = requested;
      if (top === 0 && edgeAt === null) edgeAt = now;
    },
    captureOriginalState: () => ({ top, atBottom: false, anchorKey: 'message:history-0' }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'turn-anchor', finalTop: 400 }),
    suggestVerifiedScrollStep: () => 20000,
    snapshotWindow: () => {
      if (batch > 0 && ++batchReads <= 3) now += 600;
      return {
        records: Array.from({ length: 30 + batch * 10 }, (_, i) => {
          const progress = i < 20 + batch * 10 ? 5 : Math.min(batchReads, 5);
          return record(`history-${i}`, i, `History ${i}` + (i < 30 ? '' : '.'.repeat(progress)));
        }),
        truncated: false, membershipEstablished: true
      };
    }
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxScrollStepPx: 20000, maxIterations: 150, maxDurationMs: 30000,
    maxHydrationSettleMs: 1000, oldestBoundaryQuietMs: 8000, boundaryQuietMs: 1500
  }));
  assert.equal(batch, 2, 'must continue past the first unsettled expansion');
  assert.equal(result.records.length, 50);
  assert.ok(reversedAt >= lastBatchAt + 8000, 'settling must precede the full endpoint quiet period');
  assert.equal(result.coverage.boundaryProofInvalidated, false);
  assert.equal(result.coverage.topReached, true);
  assert.equal(result.coverage.bottomReached, true);
  assert.equal(result.coverage.complete, true, JSON.stringify(result.warnings));
});

test('upward moves reaching their targets remain valid through settled layout growth', async () => {
  let now = 0, top = 1430, range = 342248, writes = 0, edgeAt = null, loaded = false, initialReads = 0;
  const adapter = {
    now: () => now,
    wait: async ms => {
      now += ms;
      if (edgeAt !== null && !loaded && now - edgeAt >= 3000) {
        loaded = true;
        range += 10000;
      }
    },
    readScrollState: () => ({ top, maxTop: range, rawTop: top - range, clientHeight: 1200 }),
    writeScrollTop: requested => {
      if (writes < 2) range += writes === 0 ? 16 : 60;
      writes++;
      top = requested;
      if (top === 0 && edgeAt === null) edgeAt = now;
    },
    captureOriginalState: () => ({ top, atBottom: false, anchorKey: 'message:known' }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'turn-anchor', finalTop: 1430 }),
    suggestVerifiedScrollStep: () => loaded ? 20000 : 960,
    snapshotWindow: () => ({
      records: [...(loaded ? [record('older', 1, 'Earlier history')] : []),
        record('known', 2, 'Known response' + '.'.repeat(writes === 0 ? ++initialReads : initialReads))],
      truncated: false, membershipEstablished: true
    })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxScrollStepPx: 20000, maxIterations: 200, maxDurationMs: 30000,
    oldestBoundaryQuietMs: 8000, boundaryQuietMs: 1500
  }));
  assert.ok(loaded, 'the extractor must remain at the edge for the next history batch');
  assert.deepEqual(result.records.map(r => r.content), ['Earlier history', 'Known response' + '.'.repeat(initialReads)]);
  assert.equal(result.coverage.complete, true, JSON.stringify(result.warnings));
  assert.equal(result.coverage.boundaryProofInvalidated, false);
});

test('layout growth cannot validate a failed move, changed content, pending content, or a changed container', async () => {
  for (const mode of ['failed-move', 'changed-content', 'pending', 'replacement', 'collapse']) {
    let top = 400, range = 1000, moved = false;
    const adapter = makeBoundaryAdapter(() => ({
      records: [record('known', 1, moved && mode === 'changed-content' ? 'Different response' : 'Known response', {
        hydrationPending: moved && mode === 'pending'
      })],
      truncated: false, membershipEstablished: true
    }));
    adapter.readScrollState = () => ({ top, maxTop: range, rawTop: top - range, clientHeight: 500 });
    adapter.writeScrollTop = requested => {
      moved = true;
      range += mode === 'collapse' ? -1 * Math.min(10, range) : 60;
      top = mode === 'failed-move' ? 10 : requested;
    };
    adapter.getScrollContainerStatus = () => ({ replacementCount: moved && mode === 'replacement' ? 1 : 0 });
    const result = await collectVirtualizedTurns(adapter, fastLimits());
    assert.equal(result.coverage.topReached, false, mode);
    assert.equal(result.coverage.complete, false, mode);
    assert.ok(result.traversalReport.rows.every(row => !row.layoutGrowthMoveVerified), mode);
  }
});

test('pending oldest-edge growth cannot hide collapse, replacement, truncation, or an idle load', async () => {
  for (const mode of ['collapse', 'replacement', 'truncation', 'idle']) {
    let now = 0, checks = 0, range = 1000;
    const adapter = makeBoundaryAdapter(() => ({
      records: [record('known', 2, 'Known response'),
        ...(checks ? [record('older', 1, 'Loading response', { hydrationPending: true })] : [])],
      truncated: mode === 'truncation' && checks > 1,
      membershipEstablished: true
    }));
    adapter.now = () => now;
    adapter.wait = async ms => {
      now += ms;
      if (ms >= 100) {
        checks++;
        range = mode === 'collapse' && checks > 1 ? 500 : 2000;
      }
    };
    adapter.readScrollState = () => ({ top: 0, rawTop: -range, maxTop: range, clientHeight: 500 });
    adapter.getScrollContainerStatus = () => ({
      replacementCount: mode === 'replacement' && checks > 1 ? 1 : 0
    });
    adapter.writeScrollTop = () => assert.fail('must observe the pinned edge without extra scroll writes');
    const result = await collectVirtualizedTurns(adapter, fastLimits({
      oldestBoundaryQuietMs: 100, maxProgressIdleMs: 400
    }));
    assert.equal(result.coverage.topReached, false, mode);
    assert.equal(result.coverage.boundaryProofInvalidated, true, mode);
    assert.ok(result.traversalReport.rows.some(row => row.waitingForHistoryHydration), mode);
    if (mode === 'idle') assert.equal(result.coverage.progressIdleExceeded, true);
    else assert.equal(result.traversalReport.rows.at(-1).waitingForHistoryHydration, false, mode);
  }
});

test('expanding oldest-edge recovery rejects changed evidence, pending records, or a changed surface', async () => {
  for (const mode of ['changed-evidence', 'pending-records', 'changed-surface']) {
    let reads = 0;
    const adapter = makeBoundaryAdapter(() => ({
      records: [record('known', 2, reads > 0 && mode === 'changed-evidence'
        ? 'different content' : 'already captured'),
        ...(reads > 0 && mode !== 'changed-evidence'
          ? [record('new', 3, 'new content', { hydrationPending: mode === 'pending-records' })] : [])],
      truncated: false, membershipEstablished: true
    }));
    adapter.readScrollState = () => {
      const range = ++reads === 1 ? 1000 : 2000;
      return { top: 0, rawTop: -range, maxTop: range, clientHeight: 500 };
    };
    adapter.getScrollContainerStatus = () => ({
      replacementCount: mode === 'changed-surface' && reads > 1 ? 1 : 0
    });
    const result = await collectVirtualizedTurns(adapter, fastLimits());
    assert.equal(result.coverage.complete, false, mode);
    assert.equal(result.coverage.topReached, false, mode);
    assert.equal(result.coverage.boundaryProofInvalidated, true, mode);
  }
});

test('waits through pinned layout growth with unchanged settled messages before delayed older history', async () => {
  let now = 0, top = 1430, range = 342328, edgeAt = null, resized = false, loaded = false;
  let lastGrowthAt = null, reversedAt = null;
  const adapter = {
    now: () => now,
    wait: async ms => {
      now += ms;
      if (edgeAt !== null && now - edgeAt >= 250 && !resized) {
        resized = true;
        range += 60; // Live failure: 342328 -> 342388, with top pinned at zero.
      }
      if (edgeAt !== null && !loaded && now - edgeAt >= 6000) {
        loaded = true;
        range += 20000;
        lastGrowthAt = now;
      }
    },
    readScrollState: () => ({ top, maxTop: range, rawTop: top - range, clientHeight: 1145 }),
    writeScrollTop: requested => {
      if (requested > top && reversedAt === null) reversedAt = now;
      top = requested;
      if (top === 0 && edgeAt === null) edgeAt = now;
    },
    captureOriginalState: () => ({ top, atBottom: false, anchorKey: 'message:known' }),
    restoreOriginalState: async () => ({
      restored: true, verified: true, method: 'turn-anchor', finalTop: 1430
    }),
    suggestVerifiedScrollStep: () => 20000,
    snapshotWindow: () => ({
      records: [...(loaded ? [record('older', 1, 'earlier history')] : []),
        record('known', 2, 'captured history')],
      truncated: false, membershipEstablished: true
    })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxScrollStepPx: 20000, maxIterations: 150, maxDurationMs: 30000,
    oldestBoundaryQuietMs: 8000, boundaryQuietMs: 1500
  }));
  assert.equal(resized, true);
  assert.equal(loaded, true, 'a settled window resize must not end history loading');
  assert.ok(reversedAt >= lastGrowthAt + 8000, 'growth restarts the full endpoint quiet period');
  assert.deepEqual(result.records.map(r => r.content), ['earlier history', 'captured history']);
  assert.equal(result.coverage.complete, true, JSON.stringify(result.warnings));
  assert.equal(result.coverage.boundaryProofInvalidated, false);
});

test('continuous pinned layout growth cannot renew the idle deadline or prove the oldest boundary', async () => {
  let now = 0, range = 1000;
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('known', 1, 'unchanged history')],
    truncated: false, membershipEstablished: true
  }));
  adapter.now = () => now;
  adapter.wait = async ms => { now += ms; range += 60; };
  adapter.readScrollState = () => ({ top: 0, maxTop: range, rawTop: -range, clientHeight: 500 });
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxProgressIdleMs: 600, oldestBoundaryQuietMs: 8000
  }));
  assert.equal(result.coverage.progressIdleExceeded, true);
  assert.equal(result.coverage.topReached, false);
  assert.equal(result.records.length, 1);
});

test('continues a progressing long traversal beyond 90 seconds and 400 iterations', async () => {
  let now = 0;
  let top = 400000;
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => ({ top, maxTop: 400000, clientHeight: 500 }),
    writeScrollTop: requested => { top = requested; },
    captureOriginalState: () => ({ top, atBottom: true }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'bottom-anchor' }),
    snapshotWindow: () => ({
      records: [record(`section-${Math.floor(top / 20000)}`, Math.floor(top / 20000), `section ${Math.floor(top / 20000)}`)],
      truncated: false, membershipEstablished: true
    })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxDurationMs: COLLECTION_LIMITS.maxDurationMs,
    maxIterations: COLLECTION_LIMITS.maxIterations,
    maxProgressIdleMs: 1000,
    settleMs: 100, hydrationMinSettleMs: 0, hydrationStablePasses: 0, maxHydrationRetries: 0
  }));
  assert.ok(result.coverage.elapsedMs > 90000);
  assert.ok(result.coverage.iterations > 400);
  assert.equal(result.records.length, 21);
  assert.equal(result.records[0].content, 'section 0');
  assert.equal(result.records.at(-1).content, 'section 20');
  assert.equal(result.coverage.complete, true, 'returning through captured messages must also renew progress');
  assert.equal(result.coverage.progressIdleExceeded, false);
});

test('range growth without new messages or movement cannot renew the progress allowance', async () => {
  let now = 0;
  let range = 1000;
  let restored = false;
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; range += 100; },
    readScrollState: () => ({ top: range, maxTop: range, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: range, atBottom: true }),
    restoreOriginalState: async () => {
      restored = true;
      return { restored: true, verified: true, method: 'bottom-anchor' };
    },
    snapshotWindow: () => ({ records: [record('kept', 1, 'captured')], truncated: false })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxDurationMs: 5000, maxProgressIdleMs: 350, settleMs: 100,
    hydrationMinSettleMs: 0, hydrationStablePasses: 0, maxHydrationRetries: 0
  }));
  assert.equal(result.coverage.progressIdleExceeded, true);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.coverage.elapsedMs < 1000);
  assert.deepEqual(result.records.map(r => r.content), ['captured']);
  assert.equal(restored, true);
});

test('newly captured history renews the allowance and remains ordered after a later stall', async () => {
  let now = 0;
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => ({ top: 500, maxTop: 1000, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 1000, atBottom: true }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'bottom-anchor' }),
    snapshotWindow: () => {
      const order = Math.max(0, 5 - Math.floor(now / 100));
      return { records: [record(`history-${order}`, order, `history ${order}`)], truncated: false };
    }
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxDurationMs: 5000, maxProgressIdleMs: 150, settleMs: 100,
    hydrationMinSettleMs: 0, hydrationStablePasses: 0, maxHydrationRetries: 0
  }));
  assert.ok(result.coverage.elapsedMs >= 650, 'new messages must renew the initial 150ms allowance');
  assert.equal(result.coverage.progressIdleExceeded, true);
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.records.map(r => r.order), [0, 1, 2, 3, 4, 5]);
  assert.equal(result.coverage.orderIndeterminate, false);
  assert.equal(result.coverage.restoration.restored, true);
});

test('an overall deadline still stops continuously advancing traversal', async () => {
  let now = 0;
  let top = 10000;
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => ({ top, maxTop: 10000, clientHeight: 500 }),
    writeScrollTop: requested => { top = requested; },
    captureOriginalState: () => ({ top, atBottom: true }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'bottom-anchor' }),
    snapshotWindow: () => ({ records: [record(`at-${top}`, top, `at ${top}`)], truncated: false })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxDurationMs: 450, maxProgressIdleMs: 200, settleMs: 100,
    hydrationMinSettleMs: 0, hydrationStablePasses: 0, maxHydrationRetries: 0
  }));
  assert.equal(result.coverage.timeBoundExceeded, true);
  assert.equal(result.coverage.progressIdleExceeded, false);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.records.length > 1);
  assert.equal(result.coverage.restoration.restored, true);
});

test('keeps captured messages partial if the deadline expires during endpoint settling', async () => {
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('kept', 1, 'captured content')], truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    boundaryQuietMs: 1500, maxDurationMs: 300
  }));
  assert.equal(result.coverage.timeBoundExceeded, true);
  assert.equal(result.coverage.topReached, false);
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.records.map(item => item.content), ['captured content']);
});

test('deduplicates by stable identity rather than repeated message text', () => {
  const collected = new Map();
  const warnings = new Set();
  const first = record('a', 1, 'same words');
  const second = record('b', 2, 'same words');

  assert.equal(mergeMountedWindow(collected, [first, second], warnings), 2);
  assert.equal(collected.size, 2);
  assert.deepEqual(Array.from(collected.keys()), ['message:a', 'message:b']);
  assert.deepEqual(Array.from(warnings), []);
});

test('retains missing and overlong identities without truncation-equivalent keys', () => {
  const overlongPrefix = 'x'.repeat(MAX_IDENTIFIER_BYTES + 1);
  const overlongA = record(`${overlongPrefix}a`, 1, 'first overlong');
  const overlongB = record(`${overlongPrefix}b`, 2, 'second overlong');
  const missing = record(null, 3, 'missing identity');
  const result = mergeOnce([overlongA, overlongB, missing]);

  assert.equal(result.collected.size, 3);
  assert.deepEqual(Array.from(result.collected.values()).map(item => item.content), [
    'first overlong', 'second overlong', 'missing identity'
  ]);
  assert.ok(Array.from(result.collected.values()).every(item => !item.stableKey));
  assert.ok(Array.from(result.collected.keys()).every(key => !key.includes(overlongPrefix)));
  assert.ok(Array.from(result.warnings).some(warning => warning.includes('overlong') && warning.includes('8 KiB')));
  assert.ok(Array.from(result.warnings).some(warning => warning.includes('no stable identity')));
});

test('preserves conflicting ordered occurrences and warns instead of replacing them', () => {
  const first = record('same', 1, 'user turn', { nodeIdentity: 'node-1' });
  const conflicting = record('same', 2, 'assistant turn', { nodeIdentity: 'node-2' });
  const result = mergeOnce([first, conflicting]);

  assert.equal(result.collected.size, 2);
  assert.deepEqual(Array.from(result.collected.values()).map(item => item.content), ['user turn', 'assistant turn']);
  assert.ok(Array.from(result.warnings).some(warning => warning.includes('Conflicting ChatGPT turn identity/snapshot')));
  assert.ok(Array.from(result.warnings).some(warning => warning.includes('distinct ordered occurrences')));
  assert.notEqual(Array.from(result.collected.keys())[0], Array.from(result.collected.keys())[1]);
});

test('retains the higher-scoring snapshot for same-order conflicts with conflict evidence', () => {
  const first = record('same', 1, 'short', { role: 'user', nodeIdentity: 'node-1' });
  const conflicting = record('same', 1, 'unrelated replacement', { role: 'assistant', nodeIdentity: 'node-2' });
  const result = mergeOnce([first, conflicting]);
  const merged = Array.from(result.collected.values())[0];

  assert.equal(result.collected.size, 1);
  assert.equal(merged.content, 'unrelated replacement');
  assert.equal(merged.role, 'assistant');
  assert.equal(merged.conflictSnapshots.length, 1);
  assert.ok(Array.from(result.warnings).some(warning => warning.includes('higher-scoring snapshot')));
});

test('snapshot comparison distinguishes whitespace from changed text without revealing content or clearing conflicts', () => {
  const result = mergeOnce([
    record('private-id', 1, 'PRIVATE alpha\nbeta'),
    record('private-id', 1, 'PRIVATE alpha  beta')
  ]);
  const records = Array.from(result.collected.values());
  const report = buildConflictReport(records);
  assert.equal(report.conflictingMessages, 1);
  const comparison = report.messages[0].comparisons[0].content;
  assert.equal(comparison.equal, false);
  assert.equal(comparison.sameNonWhitespaceText, true);
  assert.ok(result.warnings.size > 0);
  assert.equal(records[0].conflictSnapshots.length, 1);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|private-id|alpha|beta/);

  records[0].conflictSnapshots.push({ role: 'assistant', content: 'PRIVATE alpha other' });
  const changed = buildConflictReport(records).messages[0].comparisons[1].content;
  assert.equal(changed.sameNonWhitespaceText, false);
  assert.equal(changed.commonPrefixChars, 'PRIVATE alpha '.length);
  assert.equal(changed.commonSuffixChars, 0);
});

test('code remounts merge identical inline and fenced payloads while preserving fenced formatting', () => {
  const payload = 'first()\n  second()';
  const render = fenced => SCRAPER.extractTextContent(new FixtureNode('div', {}, '', [
    new FixtureNode('span', {}, 'Before'),
    fenced
      ? new FixtureNode('pre', {}, '', [new FixtureNode('code', {}, payload)])
      : new FixtureNode('code', {}, payload),
    new FixtureNode('span', {}, 'After')
  ]));
  const inline = render(false);
  const fenced = render(true);
  assert.equal(fenced.length - inline.length, 8);
  for (const values of [[inline, fenced], [fenced, inline]]) {
    const result = mergeOnce(values.map(content => record('same-code', 1, content)));
    assert.equal(result.collected.size, 1);
    assert.equal(Array.from(result.collected.values())[0].content, fenced);
    assert.equal(result.warnings.size, 0);
  }
});

test('code format comparison does not hide code edits, indentation, language, or replaced prose', () => {
  const variants = [
    ['before\n```\nx = 1\n```\nafter', 'before`x = 2`after'],
    ['before\n```\n  x = 1\n```\nafter', 'before`x = 1`after'],
    ['before\n```python\nx = 1\n```\nafter', 'before`x = 1`after'],
    ['before\n```\nx = 1\n```\nafter', 'BEFORE`x = 1`after'],
    ['before\n```\nx = 1\n```\nafter', 'beforeREPLACEDafter']
  ];
  for (const values of variants) {
    const result = mergeOnce(values.map(content => record('same-code', 1, content)));
    assert.ok(Array.from(result.warnings).some(warning => warning.includes('Conflicting')));
  }
});

test('middle section hydration retains the exact observed superset in either observation order', () => {
  const shorter = 'Introduction.Ending.';
  const longer = 'Introduction.First mounted line\nSecond mounted lineEnding.';
  for (const values of [[shorter, longer], [longer, shorter]]) {
    const result = mergeOnce(values.map(content => record('same-section', 1, content)));
    assert.equal(result.collected.size, 1);
    assert.equal(Array.from(result.collected.values())[0].content, longer);
    assert.equal(result.warnings.size, 0);
  }
});

test('middle section hydration does not accept replacements, single-word edits, indentation, or identity conflicts', () => {
  const pairs = [
    ['Start old\nsection End', 'Start new\nsection End'],
    ['Do proceed.', 'Do not proceed.'],
    ['a\nb', 'a\n  \nb']
  ];
  for (const pair of pairs) {
    const result = mergeOnce(pair.map(content => record('same-section', 1, content)));
    assert.ok(Array.from(result.warnings).some(warning => warning.includes('Conflicting')));
  }
  const result = mergeOnce([
    record('same-section', 1, 'Start.End', { role: 'user' }),
    record('same-section', 1, 'Start.New\nsectionEnd', { role: 'assistant' })
  ]);
  assert.ok(Array.from(result.warnings).some(warning => warning.includes('(role)')));
});

test('repeated identical conflicting snapshots do not exhaust the alternative retention cap', () => {
  const collected = new Map();
  const warnings = new Set();
  const options = { maxConflictSnapshots: 2 };
  mergeMountedWindow(collected, [record('same', 1, 'selected longer version')], warnings, null, options);
  for (let i = 0; i < 20; i++) {
    mergeMountedWindow(collected, [record('same', 1, i % 2 ? 'other text' : 'another variant')], warnings, null, options);
  }
  const alternatives = Array.from(collected.values())[0].conflictSnapshots;
  assert.equal(alternatives.length, 2);
  assert.deepEqual(new Set(alternatives.map(item => item.content)), new Set(['other text', 'another variant']));
  assert.equal(Array.from(warnings).some(warning => warning.includes('snapshot limit')), false);
  assert.ok(Array.from(warnings).some(warning => warning.includes('Conflicting')));
});

test('snapshot comparison bounds output and reports omitted evidence', () => {
  const records = Array.from({ length: 23 }, () => ({
    role: 'assistant', content: 'selected',
    conflictSnapshots: Array.from({ length: 7 }, () => ({ role: 'assistant', content: 'alternate' }))
  }));
  const report = buildConflictReport(records);
  assert.equal(report.conflictingMessages, 23);
  assert.equal(report.messages.length, 20);
  assert.equal(report.omittedMessages, 3);
  assert.equal(report.messages[0].comparisons.length, 4);
  assert.equal(report.messages[0].omittedAlternatives, 3);
  assert.deepEqual(buildConflictReport([{ content: 'ordinary message' }]).messages, []);
});

test('snapshot comparison distinguishes conflicting keys from conflicting message-node identities without logging IDs', () => {
  const { collected } = mergeOnce([
    record('PRIVATE-KEY', null, 'first private body', { role: 'assistant', nodeIdentity: 'PRIVATE-NODE-1' }),
    record('PRIVATE-KEY', null, 'a different and longer private body', { role: 'assistant', nodeIdentity: 'PRIVATE-NODE-2' })
  ]);
  const report = buildConflictReport([...collected.values()]);
  assert.equal(report.messages[0].comparisons[0].sameStableKey, true);
  assert.equal(report.messages[0].comparisons[0].sameNodeIdentity, false);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|private body/);
  const missingIdentity = buildConflictReport([{ content: 'a', conflictSnapshots: [{ content: 'b' }] }]);
  assert.equal(missingIdentity.messages[0].comparisons[0].sameStableKey, null);
  assert.equal(missingIdentity.messages[0].comparisons[0].sameNodeIdentity, null);
});

test('merges richer fields without discarding prior thinking, images, or source metadata', () => {
  const first = record('merge', 1, 'draft', {
    thinking: 'same reasoning',
    images: [{ url: 'https://cdn.test/one.png', fileId: 'file-one', width: 10 }],
    source: { selector: 'turn-1', node: { role: 'assistant' } }
  });
  const later = record('merge', 1, 'draft with more text', {
    thinking: 'same reasoning',
    images: [
      { url: 'https://cdn.test/one-reloaded.png', fileId: 'file-one', height: 20 },
      { url: 'https://cdn.test/two.png', fileId: 'file-two' },
      { url: 'https://cdn.test/two.png', fileId: 'file-two-reloaded', height: 30 }
    ],
    source: { messageId: 'merge', node: { order: 1 } }
  });
  const result = mergeOnce([first, later]);
  const merged = result.collected.get('message:merge');

  assert.equal(result.collected.size, 1);
  assert.equal(merged.content, 'draft with more text');
  assert.equal(merged.thinking, 'same reasoning');
  assert.deepEqual(merged.images.map(image => image.fileId), ['file-one', 'file-two']);
  assert.equal(merged.images[0].width, 10);
  assert.equal(merged.images[0].height, 20);
  assert.deepEqual(merged.source.node, { role: 'assistant', order: 1 });
  assert.equal(merged.source.selector, 'turn-1');
  assert.equal(merged.source.messageId, 'merge');
});

test('settles delayed text, image, and thinking hydration beyond one hundred milliseconds', async () => {
  let adapter;
  adapter = makeBoundaryAdapter(() => {
    const readyText = adapter.currentTime() >= 120;
    const readyImage = adapter.currentTime() >= 160;
    const readyThinking = adapter.currentTime() >= 200;
    return {
      records: [record('hydrating', 1, readyText ? 'delayed text' : '', {
        thinking: readyThinking ? 'delayed thinking' : null,
        images: readyImage ? [{ url: 'https://cdn.test/delayed.png', fileId: 'delayed-file' }] : []
      })],
      truncated: false
    };
  });
  const result = await collectVirtualizedTurns(adapter, {
    maxIterations: 60,
    maxDurationMs: 20000,
    settleMs: 1,
    hydrationPollMs: 40,
    hydrationMinSettleMs: 160,
    hydrationStablePasses: 2,
    maxHydrationRetries: 10,
    maxHydrationSettleMs: 500
  });

  const hydrated = result.records.find(item => item.key === 'message:hydrating');
  assert.ok(adapter.currentTime() > 100);
  assert.equal(hydrated.content, 'delayed text');
  assert.equal(hydrated.thinking, 'delayed thinking');
  assert.deepEqual(hydrated.images.map(image => image.fileId), ['delayed-file']);
  assert.equal(result.coverage.unresolved, 0);
  assert.equal(result.coverage.complete, true);
});

test('keeps an unresolved empty mounted turn as evidence and marks partial coverage', async () => {
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('empty', 1, '')],
    truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, {
    maxIterations: 20,
    maxDurationMs: 5000,
    settleMs: 1,
    hydrationPollMs: 40,
    hydrationMinSettleMs: 160,
    hydrationStablePasses: 2,
    maxHydrationRetries: 5,
    maxHydrationSettleMs: 200
  });

  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].content, '');
  assert.equal(result.coverage.covered, 0);
  assert.equal(result.coverage.unresolved, 1);
  assert.equal(result.coverage.total, 1);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.partial, true);
  assert.ok(result.warnings.some(warning => warning.includes('empty or unhydrated')));
});

test('populated pending turns remain unresolved until a ready observation proves hydration', async () => {
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('pending', 1, 'visible while loading', {
      hydrationPending: true,
      ariaBusy: 'true'
    })],
    truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    hydrationPollMs: 1,
    hydrationMinSettleMs: 1,
    maxHydrationRetries: 3,
    maxHydrationSettleMs: 10
  }));

  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].content, 'visible while loading');
  assert.equal(result.records[0].hydrationPending, true);
  assert.equal(result.coverage.covered, 0);
  assert.equal(result.coverage.unresolved, 1);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.warnings.some(warning => warning.includes('hydration-pending')));
  assert.equal(result.warnings.some(warning => warning.includes('empty or unhydrated')), false,
    'a readable turn that is explicitly pending should not also be described as empty');
});

test('retains intermediate hydration observations for thinking, images, and source metadata', async () => {
  let snapshots = 0;
  const adapter = makeBoundaryAdapter(() => {
    snapshots++;
    if (snapshots === 1) {
      return {
        records: [record('intermediate', 1, 'base', {
          source: { phase: 'initial' }
        })],
        truncated: false
      };
    }
    if (snapshots === 2) {
      return {
        records: [record('intermediate', 1, 'base', {
          thinking: 'only seen during hydration',
          images: [{ url: 'https://cdn.test/intermediate.png', fileId: 'intermediate-file', width: 12 }],
          source: { phase: 'intermediate', trace: 'only-intermediate'
          }
        })],
        truncated: false
      };
    }
    return {
      records: [record('intermediate', 1, 'base hydrated', {
        source: { phase: 'final' }
      })],
      truncated: false
    };
  });
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    hydrationPollMs: 1,
    hydrationMinSettleMs: 1,
    maxHydrationRetries: 3,
    maxHydrationSettleMs: 10
  }));
  const merged = result.records.find(item => item.key === 'message:intermediate');

  assert.equal(merged.thinking, 'only seen during hydration');
  assert.deepEqual(merged.images.map(image => image.fileId), ['intermediate-file']);
  assert.equal(merged.source.trace, 'only-intermediate');
  assert.ok(merged.hydrationObservations.some(observation => observation.source?.trace === 'only-intermediate'));
  assert.ok(result.warnings.some(warning => warning.includes('source.phase')));
});

test('stores hydration observations oldest-to-newest in chronological order', async () => {
  const phases = ['draft', 'draft plus', 'final'];
  let snapshots = 0;
  const adapter = makeBoundaryAdapter(() => {
    const content = phases[Math.min(snapshots++, phases.length - 1)];
    return { records: [record('chronological', 1, content)], truncated: false };
  });
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0,
    boundaryStablePasses: 2
  }));

  assert.deepEqual(
    result.records[0].hydrationObservations.map(observation => observation.content),
    phases
  );
});

test('coalesces turn-based and missing identity observations when stronger identity arrives', () => {
  const upgraded = mergeOnce([
    record(null, 1, 'draft', {
      key: 'turn:conversation-turn-1',
      stableKey: 'turn:conversation-turn-1',
      nodeIdentity: 'node-upgrade'
    }),
    record('strong-id', 1, 'draft with id', { nodeIdentity: 'node-upgrade' })
  ]);
  assert.equal(upgraded.collected.size, 1);
  assert.deepEqual(Array.from(upgraded.collected.keys()), ['message:strong-id']);
  assert.equal(upgraded.collected.get('message:strong-id').stableKey, 'message:strong-id');

  const missingToStrong = mergeOnce([
    record(null, null, 'same turn', { nodeIdentity: 'node-missing', occurrenceId: 'occurrence-1' }),
    record('strong-missing', null, 'same turn', { nodeIdentity: 'node-missing', occurrenceId: 'occurrence-1' })
  ]);
  assert.equal(missingToStrong.collected.size, 1);
  assert.deepEqual(Array.from(missingToStrong.collected.keys()), ['message:strong-missing']);
});

test('never downgrades a message identity to a weaker turn identity', () => {
  const result = mergeOnce([
    record('owner', 1, 'message evidence', {
      nodeIdentity: 'node-owner'
    }),
    record(null, 1, 'message evidence plus hydration', {
      key: 'turn:conversation-turn-01',
      stableKey: 'turn:conversation-turn-01',
      nodeIdentity: 'node-owner'
    })
  ]);

  assert.equal(result.collected.size, 1);
  assert.deepEqual(Array.from(result.collected.keys()), ['message:owner']);
  assert.equal(result.collected.get('message:owner').stableKey, 'message:owner');
  assert.match(result.collected.get('message:owner').content, /hydration/);
});

test('warns on conflicting image metadata instead of silently discarding evidence', () => {
  const result = mergeOnce([
    record('image-conflict', 1, 'image', {
      images: [{ url: 'https://cdn.test/conflict.png', fileId: 'conflict-file', width: 10 }]
    }),
    record('image-conflict', 1, 'image', {
      images: [{ url: 'https://cdn.test/conflict.png', fileId: 'conflict-file', width: 20 }]
    })
  ]);
  const image = result.collected.get('message:image-conflict').images[0];

  assert.equal(image.width, 10);
  assert.ok(Array.from(result.warnings).some(warning => warning.includes('image.width')));
});

test('bounds record normalization, matching, topology, and restoration under stress', async () => {
  let snapshots = 0;
  let restoreCalls = 0;
  const requestedWindowLimits = [];
  const adapter = {
    now: () => 0,
    wait: async () => {},
    readScrollState: () => ({ top: 500, maxTop: 1000, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 1000, atBottom: true }),
    restoreOriginalState: async () => {
      restoreCalls++;
      return { restored: true, verified: true, method: 'bottom-anchor', finalTop: 1000, finalMaxTop: 1000 };
    },
    snapshotWindow: limit => {
      requestedWindowLimits.push(limit);
      snapshots++;
      return {
        records: Array.from({ length: 100 }, (_, index) => record(`stress-${snapshots}-${index}`, null, `stress-${snapshots}-${index}`)),
        truncated: false
      };
    }
  };
  const result = await collectVirtualizedTurns(adapter, {
    maxIterations: 2,
    maxDurationMs: 5000,
    settleMs: 1,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0,
    maxWindowRecords: 8,
    maxRecords: 12,
    maxTopologyNodes: 4,
    maxTopologyEdges: 6
  });

  assert.ok(result.records.length <= 12);
  assert.ok(requestedWindowLimits.every(limit => limit <= 8));
  assert.ok(snapshots <= 3);
  assert.equal(restoreCalls, 1);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.partial, true);
  assert.equal(result.coverage.recordLimitReached, true);
  assert.equal(result.coverage.windowRecordLimitReached, true);
  assert.equal(result.coverage.topologyLimitReached, true);
  assert.ok(result.warnings.some(warning => warning.includes('record limit')));
  assert.ok(result.warnings.some(warning => warning.includes('topology limit')));
});

test('uses overlapping-window constraints for missing-order chronology', async () => {
  let top = 50;
  const adapter = {
    now: () => 0,
    wait: async () => {},
    readScrollState: () => ({ top, maxTop: 50, clientHeight: 50 }),
    writeScrollTop: requested => { top = requested; },
    captureOriginalState: () => ({ top: 50, atBottom: true }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'bottom-anchor', finalTop: 50, finalMaxTop: 50 }),
    snapshotWindow: () => {
      if (top >= 50) return { records: [record('b', null, 'b'), record('c', null, 'c')], truncated: false };
      return { records: [record('a', null, 'a'), record('b', null, 'b')], truncated: false };
    }
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxScrollStepPx: 400 }));

  assert.deepEqual(result.records.map(item => item.content), ['a', 'b', 'c']);
  assert.equal(result.coverage.orderIndeterminate, false);
  assert.equal(result.coverage.complete, true);
});

test('marks missing-order captures partial when windows provide no cross-window constraint', async () => {
  let top = 50;
  const adapter = {
    now: () => 0,
    wait: async () => {},
    readScrollState: () => ({ top, maxTop: 50, clientHeight: 50 }),
    writeScrollTop: requested => { top = requested; },
    captureOriginalState: () => ({ top: 50, atBottom: true }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'bottom-anchor', finalTop: 50, finalMaxTop: 50 }),
    snapshotWindow: () => top >= 50
      ? { records: [record('b', null, 'b')], truncated: false }
      : { records: [record('a', null, 'a')], truncated: false }
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxScrollStepPx: 400 }));

  assert.equal(result.records.length, 2);
  assert.equal(result.coverage.orderIndeterminate, true);
  assert.equal(result.coverage.partial, true);
  assert.ok(result.warnings.some(warning => warning.includes('order remained indeterminate')));
});

test('returns an honest partial result when scrolling makes no progress', async () => {
  let now = 0;
  let restored = false;
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => ({ top: 500, maxTop: 1000, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 500, atBottom: false }),
    restoreOriginalState: async () => {
      restored = true;
      return { restored: true, method: 'raw-offset', originalTop: 500, finalTop: 500 };
    },
    snapshotWindow: () => ({ records: [record('only', 1, 'captured')], truncated: false })
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxProgressIdleMs: 10 }));

  assert.equal(result.records.length, 1);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.partial, true);
  assert.equal(result.coverage.topReached, false);
  assert.equal(restored, true);
  assert.equal(result.coverage.progressIdleExceeded, true);
  assert.equal(result.coverage.timeBoundExceeded, false);
  assert.ok(result.warnings.some(warning => warning.includes('progress timeout')));
  assert.ok(!result.warnings.some(warning => warning.includes('traversal reached its time bound')));
  assert.ok(result.warnings.some(warning => warning.includes('oldest ChatGPT boundary')));
  assert.equal(result.coverage.restoration.restored, false);
});

test('keeps an independent restoration deadline visible after progress-idle expiry', async () => {
  let now = 0;
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => ({ top: 500, maxTop: 1000, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 500, atBottom: false }),
    restoreOriginalState: async () => { throw new Error('restoration reached deadline'); },
    snapshotWindow: () => ({ records: [record('idle-deadline', 1, 'captured')], truncated: false })
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxProgressIdleMs: 10 }));

  assert.equal(result.coverage.progressIdleExceeded, true);
  assert.equal(result.coverage.timeBoundExceeded, true);
  assert.equal(result.coverage.partial, true);
  assert.equal(result.coverage.domDeadlineReached, true);
  assert.ok(result.warnings.some(warning => warning.includes('traversal reached its time bound')));
});

test('counts the independent restoration grace timeout after progress-idle expiry', async () => {
  let now = 0;
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => ({ top: 500, maxTop: 1000, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 500, atBottom: false }),
    restoreOriginalState: () => new Promise(() => {}),
    snapshotWindow: () => ({ records: [record('idle-restoration-timeout', 1, 'captured')], truncated: false })
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxProgressIdleMs: 10 }));

  assert.equal(result.coverage.progressIdleExceeded, true);
  assert.equal(result.coverage.timeBoundExceeded, true);
  assert.equal(result.coverage.partial, true);
  assert.equal(result.coverage.restoration.restored, false);
  assert.ok(result.warnings.some(warning => warning.includes('traversal reached its time bound')));
});

test('reports an honest no-wait timeout when the deadline expires before settling', async () => {
  let clock = 0;
  const waits = [];
  let restoreCalls = 0;
  const adapter = {
    now: () => clock,
    wait: async ms => { waits.push(ms); clock += ms; },
    readScrollState: () => ({ top: 0, maxTop: 0, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 0, atBottom: true }),
    restoreOriginalState: async () => {
      restoreCalls++;
      return { restored: true, verified: true, method: 'bottom-anchor' };
    },
    snapshotWindow: () => ({ records: [record('deadline', 1, 'bounded')], truncated: false })
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxDurationMs: 0,
    settleMs: 100,
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0
  }));

  assert.equal(restoreCalls, 1);
  assert.deepEqual(waits, []);
  assert.equal(result.coverage.timeBoundExceeded, true);
  assert.ok(result.coverage.elapsedMs >= result.coverage.maxDurationMs);
  assert.equal(result.coverage.complete, false);
});

test('caps a settle wait when a positive short deadline remains', async () => {
  let clock = 0;
  const waits = [];
  let restoreCalls = 0;
  const adapter = {
    now: () => clock,
    wait: async ms => { waits.push(ms); clock += ms; },
    readScrollState: () => ({ top: 0, maxTop: 0, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 0, atBottom: true }),
    restoreOriginalState: async () => {
      restoreCalls++;
      return { restored: true, verified: true, method: 'bottom-anchor' };
    },
    snapshotWindow: () => {
      // Leave a deterministic 1ms positive budget after synchronous snapshot
      // production, so the 100ms settle request must be capped.
      clock = 999;
      return { records: [record('deadline-short', 1, 'bounded')], truncated: false };
    }
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxDurationMs: 1000,
    settleMs: 100,
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0
  }));

  assert.equal(restoreCalls, 1);
  assert.deepEqual(waits, [1]);
  assert.ok(waits[0] > 0 && waits[0] < 100);
  assert.equal(result.coverage.timeBoundExceeded, true);
  assert.ok(result.coverage.elapsedMs >= 1000);
  assert.equal(result.coverage.complete, false);
});

test('races a slow asynchronous snapshot against the total deadline', async () => {
  let timer = null;
  let restoreCalls = 0;
  const adapter = {
    now: () => 0,
    wait: async () => {},
    readScrollState: () => ({ top: 0, maxTop: 0, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 0, atBottom: true }),
    restoreOriginalState: async () => {
      restoreCalls++;
      return { restored: true, verified: true, method: 'bottom-anchor' };
    },
    snapshotWindow: () => new Promise(resolve => {
      timer = setTimeout(() => resolve({
        records: [record('late', 1, 'late evidence')],
        truncated: false
      }), 100);
    })
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxDurationMs: 20,
    settleMs: 1,
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0
  }));
  if (timer !== null) clearTimeout(timer);

  assert.equal(restoreCalls, 1);
  assert.equal(result.coverage.timeBoundExceeded, true);
  assert.ok(result.coverage.elapsedMs >= 20);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.warnings.some(warning => warning.includes('snapshot')));
});

test('reports synchronous snapshot overrun honestly after bounded cooperative work', async () => {
  let virtualNow = 0;
  const adapter = {
    now: () => virtualNow,
    wait: async () => {},
    readScrollState: () => ({ top: 0, maxTop: 0, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 0, atBottom: true }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'bottom-anchor' }),
    snapshotWindow: () => {
      for (let index = 0; index < 100; index++) virtualNow++;
      return { records: [record('sync-late', 1, 'synchronous evidence')], truncated: false };
    }
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxDurationMs: 30,
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0
  }));

  assert.ok(result.coverage.elapsedMs >= 100);
  assert.equal(result.coverage.timeBoundExceeded, true);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.warnings.some(warning => warning.includes('snapshot')));
});

test('terminates at the iteration bound while still restoring state', async () => {
  let snapshots = 0;
  let restored = false;
  const adapter = {
    now: () => 0,
    wait: async () => {},
    readScrollState: () => ({ top: 500, maxTop: 1000, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 1000, atBottom: true }),
    restoreOriginalState: async () => {
      restored = true;
      return { restored: true, verified: true, method: 'bottom-anchor', finalTop: 1000, finalMaxTop: 1000 };
    },
    snapshotWindow: () => ({ records: [record(`bound-${snapshots++}`, 1, 'new evidence')], truncated: false })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxIterations: 1 }));

  assert.equal(restored, true);
  assert.equal(result.coverage.iterationBoundReached, true);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.warnings.some(warning => warning.includes('iteration bound')));
});

test('restores in finally when a later mounted-window snapshot throws', async () => {
  let snapshots = 0;
  let restored = false;
  let now = 0;
  let top = 1000;
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => ({ top, maxTop: 1000, clientHeight: 500 }),
    writeScrollTop: requested => { top = requested; },
    captureOriginalState: () => ({ top: 1000, atBottom: true }),
    restoreOriginalState: async () => {
      restored = true;
      top = 1000;
      return { restored: true, verified: true, method: 'bottom-anchor', originalTop: 1000, finalTop: 1000, finalMaxTop: 1000 };
    },
    snapshotWindow: () => {
      snapshots++;
      if (snapshots > 1) throw new Error('synthetic DOM replacement');
      return { records: [record('safe', 1, 'safe snapshot')], truncated: false };
    }
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxIterations: 5 }));

  assert.equal(restored, true);
  assert.equal(result.records.length, 1);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.warnings.some(warning => warning.includes('synthetic DOM replacement')));
});

test('capture failure still invokes cleanup and reports partial restoration', async () => {
  let restoreCalls = 0;
  const adapter = {
    now: () => 0,
    wait: async () => {},
    readScrollState: () => ({ top: 0, maxTop: 0, clientHeight: 500 }),
    writeScrollTop() {},
    captureOriginalState: () => { throw new Error('anchor capture failed'); },
    restoreOriginalState: async () => {
      restoreCalls++;
      return { restored: true, verified: true, method: 'bottom-anchor' };
    },
    snapshotWindow: () => ({ records: [record('never', 1, 'not reached')], truncated: false })
  };
  const result = await collectVirtualizedTurns(adapter, fastLimits());

  assert.equal(restoreCalls, 1);
  assert.equal(result.coverage.restoration.restored, false);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.warnings.some(warning => warning.includes('anchor capture failed')));
  assert.ok(result.warnings.some(warning => warning.includes('could not be restored')));
});

test('rejects raw-offset restoration after an anchor is removed or replaced', async () => {
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('anchor', 1, 'captured')],
    truncated: false
  }), {
    restoration: {
      restored: true,
      method: 'raw-offset',
      originalTop: 20,
      finalTop: 20
    }
  });
  adapter.captureOriginalState = () => ({
    top: 20,
    atBottom: false,
    anchorKey: 'message:anchor',
    anchorViewportTop: 100,
    anchorNode: { replaced: false }
  });
  const result = await collectVirtualizedTurns(adapter, fastLimits());

  assert.equal(result.coverage.restoration.restored, false);
  assert.equal(result.coverage.restoration.method, 'raw-offset');
  assert.ok(result.warnings.some(warning => warning.includes('could not be restored')));
});

test('turn order parsing and fallback ordering are deterministic', () => {
  assert.equal(parseTurnOrder('conversation-turn-42'), 42);
  assert.equal(parseTurnOrder('other'), null);

  const sorted = sortCollectedTurns([
    { key: 'fallback', order: null, discoverySequence: 0 },
    { key: 'two', order: 2, discoverySequence: 2 },
    { key: 'one', order: 1, discoverySequence: 1 }
  ]);
  assert.deepEqual(sorted.map(item => item.key), ['one', 'two', 'fallback']);
  assert.equal(COLLECTION_LIMITS.maxIterations, 4000);
  assert.equal(COLLECTION_LIMITS.maxDurationMs, 900000);
});

test('settling accepts code-fence remounts with identical code content', async () => {
  let observation = 0;
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('code', 1, observation++ % 2
      ? 'Before\n```\na()\n  b()\n```\nAfter'
      : 'Before`a()\n  b()`After', { hydrationPending: false })],
    truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxHydrationRetries: 3 }));
  assert.equal(result.coverage.hydrationUnstable, false);
  assert.equal(result.coverage.unresolved, 0);
  assert.equal(result.coverage.complete, true);
  assert.match(result.records[0].content, /```/);
});

test('later stable rich snapshots recover a temporarily unstable hydration window', async () => {
  let observation = 0;
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('recover', 1, 'Body' + '.'.repeat(Math.min(++observation, 5)), { hydrationPending: false })],
    truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    hydrationStablePasses: 2, maxHydrationRetries: 3, maxHydrationSettleMs: 3
  }));
  assert.ok(observation > 5);
  assert.equal(result.records[0].content, 'Body.....');
  assert.equal(result.records[0].hydrationUnstable, false);
  assert.equal(result.coverage.hydrationUnstable, false);
  assert.equal(result.coverage.unresolved, 0);
  assert.equal(result.coverage.complete, true);
  assert.equal(result.warnings.some(warning => /unstable|unhydrated|stability was not proven/.test(warning)), false);
});

test('hydration recovery requires settled proof of all retained content and media', () => {
  const original = record('verify', 1, 'Full rich content', {
    hydrationUnstable: true, hydrationPending: false,
    images: [{ url: 'https://example.test/image.png', fileId: 'image' }]
  });
  const candidates = [
    record('verify', 1, 'Full rich content', { hydrationPending: false }),
    record('verify', 1, 'Full rich content', { hydrationPending: false, hydrationSettled: true }),
    record('verify', 1, 'content', { hydrationPending: false, hydrationSettled: true, images: original.images }),
    record('verify', 1, 'Full rich content', { hydrationPending: true, hydrationSettled: true, images: original.images })
  ];
  for (const candidate of candidates) {
    const result = mergeOnce([original, candidate]);
    assert.equal(Array.from(result.collected.values())[0].hydrationUnstable, true);
  }
});

test('identical final snapshots do not prove a boundary when intervening hydration reads keep changing', async () => {
  let reads = 0;
  const adapter = makeBoundaryAdapter(() => ({
    // Each settling attempt ends on A, but its intervening B never settles.
    records: [record('changing', 1, ['A', 'B', 'A'][reads++ % 3], { hydrationPending: false })],
    truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxHydrationRetries: 2, boundaryQuietMs: 5, oldestBoundaryQuietMs: 5,
    maxProgressIdleMs: 50
  }));
  assert.equal(result.coverage.topReached, false);
  assert.equal(result.coverage.bottomReached, false);
  assert.equal(result.coverage.progressIdleExceeded, true);
  assert.ok(result.traversalReport.rows.some(row => row.sameWindowAsBefore && !row.settled));
});

test('stationary hydration observations can establish stability across slow snapshot calls', async () => {
  let now = 0;
  const adapter = makeBoundaryAdapter(() => {
    now += 1100; // A single read consumes the local one-second settling allowance.
    return { records: [record('slow', 1, 'unchanged full message', { hydrationPending: false })],
      truncated: false };
  });
  adapter.now = () => now;
  adapter.wait = async ms => { now += ms; };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxDurationMs: 30000, maxProgressIdleMs: 20000,
    maxHydrationSettleMs: 1000, hydrationMinSettleMs: 160,
    hydrationPollMs: 40, boundaryQuietMs: 1500
  }));
  assert.equal(result.coverage.hydrationUnstable, false);
  assert.equal(result.coverage.unresolved, 0);
  assert.equal(result.coverage.complete, true);
  assert.equal(result.records[0].content, 'unchanged full message');
});

test('scroll writes require fresh hydration comparisons even when mounted content stays identical', async () => {
  let now = 0, top = 1000;
  const adapter = makeBoundaryAdapter(() => {
    now += 1100;
    return { records: [record('slow', 1, 'unchanged full message', { hydrationPending: false })],
      truncated: false };
  });
  adapter.now = () => now;
  adapter.wait = async ms => { now += ms; };
  adapter.readScrollState = () => ({ top, maxTop: 1000, clientHeight: 500 });
  adapter.writeScrollTop = value => { top = value; };
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxDurationMs: 40000, maxProgressIdleMs: 30000,
    maxHydrationSettleMs: 1000, hydrationMinSettleMs: 160, hydrationPollMs: 40
  }));
  const movements = result.traversalReport.rows.filter(row => row.requestedTop !== null);
  assert.ok(movements.length > 0);
  assert.ok(movements.every(row => row.settled === false), 'do not reuse pre-scroll stability');
  assert.equal(result.coverage.complete, true);
});

test('latches unstable hydration when rich observations never stabilize', async () => {
  let observation = 0;
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('unstable', 1, `changing-${observation++}`, { hydrationPending: false })],
    truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    hydrationStablePasses: 2,
    maxHydrationRetries: 3,
    maxHydrationSettleMs: 3
  }));

  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].hydrationUnstable, true);
  assert.equal(result.coverage.hydrationUnstable, true);
  assert.equal(result.coverage.unresolved, 1);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.warnings.some(warning => warning.includes('did not stabilize')));
  assert.equal(result.warnings.filter(warning => warning.includes('did not stabilize')).length, 1);
  assert.equal(result.warnings.some(warning => warning.includes('empty or unhydrated')), false,
    'unstable hydration already explains why the record is unresolved');
});

test('latches hydration history truncation instead of silently slicing it', async () => {
  const history = Array.from({ length: 45 }, (_, index) => ({
    discoverySequence: index,
    content: `history-${index}`,
    thinking: null,
    pending: { known: false, pending: false },
    images: [],
    source: { observation: index }
  }));
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('history', 1, 'latest', { hydrationObservations: history })],
    truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0,
    maxHydrationObservations: 100
  }));
  const retained = result.records[0];

  assert.equal(result.coverage.effectiveLimits.maxHydrationObservations, COLLECTION_LIMITS.maxHydrationObservations);
  assert.equal(retained.hydrationObservations.length, COLLECTION_LIMITS.maxHydrationObservations);
  assert.equal(retained.hydrationHistoryTruncated, true);
  assert.ok(retained.hydrationObservationCount >= 45);
  assert.equal(result.coverage.hydrationHistoryTruncated, true);
  assert.equal(result.coverage.hydrationHistoryTruncatedCount, 1);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.warnings.some(warning => warning.includes('history exceeded')));
  assert.ok(result.warnings.some(warning => warning.includes('history was truncated')));
});

test('bounds huge identifiers and rejects prefixed-key overflow without raw exposure', () => {
  const huge = 'z'.repeat(MAX_IDENTIFIER_BYTES + 100000);
  const overlong = mergeOnce([{
    messageId: huge,
    order: 1,
    role: 'assistant',
    content: 'overlong identifier content',
    images: []
  }]);
  const prefixOverflow = mergeOnce([{
    messageId: 'p'.repeat(MAX_IDENTIFIER_BYTES - 'message:'.length + 1),
    order: 2,
    role: 'assistant',
    content: 'prefix overflow content',
    images: []
  }]);

  assert.equal(boundIdentifier(huge).state, 'overlong');
  assert.equal(overlong.collected.size, 1);
  assert.equal(overlong.collected.values().next().value.stableKey, null);
  assert.ok(Array.from(overlong.warnings).some(warning => warning.includes('overlong identifier')));
  assert.ok(!JSON.stringify(Array.from(overlong.collected.values())).includes(huge.slice(0, 64)));
  assert.equal(prefixOverflow.collected.values().next().value.stableKey, null);
  assert.ok(Array.from(prefixOverflow.warnings).some(warning => warning.includes('overlong identifier')));
  assert.ok(!JSON.stringify(Array.from(prefixOverflow.collected.values())).includes('p'.repeat(64)));
});

test('captures substantive already-rendered thinking without clicking or retaining stale nodes', () => {
  let clicked = false;
  const thinking = new FixtureNode('div', { 'data-thinking-content': 'true' },
    'Thinking\nThe model compared the available evidence before selecting the final answer.\nDone');
  const control = new FixtureNode('button', {}, 'Thought for 9 seconds');
  control.click = () => { clicked = true; };
  const content = new FixtureNode('div', { class: 'markdown' }, 'visible answer');
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [content, thinking, control]);

  const snapshot = SCRAPER.snapshotTurn(turn, 0);

  assert.match(snapshot.thinking, /compared the available evidence/);
  assert.equal(snapshot.hydrationPending, false);
  assert.equal(clicked, false);
});

test('a thinking control does not scan unrelated page DOM for portal panels', () => {
  const navigation = new FixtureNode('nav', {}, '',
    Array.from({ length: COLLECTION_LIMITS.maxDomScanNodes + 100 }, () => new FixtureNode('span')));
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [
    new FixtureNode('div', { class: 'markdown' }, 'ANSWER CONTENT'),
    new FixtureNode('button', {}, 'Thought for 9 seconds')
  ]);
  const body = new FixtureNode('body', {}, '', [navigation, turn]);
  const doc = {
    body,
    documentElement: body,
    querySelectorAll(selector) { return body.querySelectorAll(selector); }
  };
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = doc;
  global.window = { innerHeight: 800 };
  try {
    const snapshot = SCRAPER.snapshotTurn(turn, 0);
    assert.equal(snapshot.content, 'ANSWER CONTENT');
    assert.equal(snapshot.domScanTruncated, false);
    assert.equal(snapshot.domScanNodeCapped, false);
    assert.match(snapshot.thinking, /reasoning hidden by ChatGPT/);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('scopes mounted snapshots to the visible active conversation container', () => {
  const staleTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-99',
    'data-turn': 'assistant',
    style: 'display: none'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'STALE OLD CONVERSATION')]);
  const currentTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'CURRENT CONVERSATION')]);
  const activeContainer = new FixtureNode('div', {}, '', [currentTurn]);
  const body = new FixtureNode('body');
  body.appendChild(activeContainer);
  const documentFixture = {
    body,
    documentElement: body,
    scrollingElement: activeContainer,
    querySelectorAll: () => [staleTurn, currentTurn]
  };
  activeContainer.ownerDocument = documentFixture;
  activeContainer.isConnected = true;
  activeContainer.scrollTop = 0;
  activeContainer.scrollHeight = 500;
  activeContainer.clientHeight = 500;
  activeContainer.scrollTo = ({ top }) => { activeContainer.scrollTop = top; };

  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = documentFixture;
  global.window = { innerHeight: 800 };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(activeContainer);
    const snapshot = adapter.snapshotWindow(10);
    const directSnapshot = SCRAPER.snapshotMountedWindow(10);

    assert.equal(snapshot.membershipEstablished, true);
    assert.deepEqual(snapshot.records.map(item => item.content), ['CURRENT CONVERSATION']);
    assert.equal(snapshot.records.some(item => item.content.includes('STALE')), false);
    assert.deepEqual(directSnapshot.records.map(item => item.content), ['CURRENT CONVERSATION']);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('selects the sole visible conversation without a synthetic active marker', async () => {
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'VISIBLE CHATGPT MESSAGE')]);
  const conversationScroller = new FixtureNode('main', {}, '', [turn]);
  const body = new FixtureNode('body', {}, '', [conversationScroller]);
  const html = new FixtureNode('html', {}, '', [body]);
  const documentFixture = {
    body,
    documentElement: html,
    scrollingElement: html,
    title: 'Live-shaped fixture - ChatGPT'
  };
  conversationScroller.ownerDocument = documentFixture;
  conversationScroller.isConnected = true;
  conversationScroller.scrollTop = 0;
  conversationScroller.scrollHeight = 1000;
  conversationScroller.clientHeight = 500;
  conversationScroller.scrollTo = ({ top }) => { conversationScroller.scrollTop = top; };

  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = documentFixture;
  global.window = { innerHeight: 800 };
  try {
    const discovery = discoverActiveConversationSurface();
    assert.equal(discovery.ambiguous, false);
    assert.equal(discovery.container, conversationScroller);
    const result = await SCRAPER.extract();
    assert.deepEqual(result.messages.map(message => message.content), ['VISIBLE CHATGPT MESSAGE']);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('captures both labeled messages from current data-turn-key exchange wrappers', async () => {
  const exchange = (key, userText, assistantText) => {
    const userBranch = new FixtureNode('div', { class: 'block-BQZwFn' }, '', [
      new FixtureNode('h4', { class: 'sr-only' }, 'You said:'),
      new FixtureNode('div', {}, userText)
    ]);
    const assistantMessage = new FixtureNode('div', {
      'data-chatgpt-selection-message-id': `message-${key}`
    }, '', [new FixtureNode('div', { 'data-markdown-text-style': 'true' }, '', [
      new FixtureNode('p', {}, assistantText)
    ])]);
    const assistantBranch = new FixtureNode('div', { class: 'block-BQZwFn' }, '', [
      new FixtureNode('div', { 'data-content-search-unit-key': `unit-${key}` }, '', [
        new FixtureNode('h4', { class: 'sr-only', 'data-conversation-role': 'assistant' }, 'ChatGPT said:'),
        assistantMessage
      ])
    ]);
    return new FixtureNode('div', { 'data-turn-key': key }, '', [
      new FixtureNode('div', { 'data-content-search-turn-key': `search-${key}` }, '', [
        new FixtureNode('div', { class: 'flex flex-col gap-3' }, '', [userBranch, assistantBranch])
      ])
    ]);
  };
  const scroller = new FixtureNode('main', {}, '', [
    exchange('exchange-a', 'FIRST USER CONTENT', 'FIRST ASSISTANT CONTENT'),
    exchange('exchange-b', 'SECOND USER CONTENT', 'SECOND ASSISTANT CONTENT')
  ]);
  const body = new FixtureNode('body', {}, '', [scroller]);
  const html = new FixtureNode('html', {}, '', [body]);
  const doc = { body, documentElement: html, scrollingElement: html, title: 'Current ChatGPT fixture' };
  scroller.ownerDocument = doc;
  scroller.isConnected = true;
  scroller.scrollTop = 0;
  scroller.scrollHeight = 1000;
  scroller.clientHeight = 500;
  scroller.scrollTo = ({ top }) => { scroller.scrollTop = top; };

  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = doc;
  global.window = { innerHeight: 800 };
  try {
    const discovery = discoverActiveConversationSurface();
    assert.equal(discovery.ambiguous, false);
    assert.equal(discovery.candidateCount, 2);
    assert.equal(discovery.container, scroller);
    const snapshot = SCRAPER.snapshotMountedWindow(10, scroller);
    assert.deepEqual(snapshot.records.map(item => item.role), ['user', 'assistant', 'user', 'assistant']);
    assert.deepEqual(snapshot.records.map(item => item.content), [
      'FIRST USER CONTENT', 'FIRST ASSISTANT CONTENT',
      'SECOND USER CONTENT', 'SECOND ASSISTANT CONTENT'
    ]);
    assert.equal(new Set(snapshot.records.map(item => item.key)).size, 4);
    const extracted = await SCRAPER.extract();
    assert.deepEqual(extracted.messages.map(item => item.role), ['user', 'assistant', 'user', 'assistant']);
    assert.deepEqual(extracted.messages.map(item => item.content), [
      'FIRST USER CONTENT', 'FIRST ASSISTANT CONTENT',
      'SECOND USER CONTENT', 'SECOND ASSISTANT CONTENT'
    ]);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('a long current-style exchange stays within the per-record DOM budget', () => {
  let assistantContent = new FixtureNode('div', { 'data-markdown-text-style': 'true' }, '',
    Array.from({ length: 180 }, (_, index) => new FixtureNode('p', {}, '', [
      new FixtureNode('span', {}, `PARAGRAPH ${index} ${'content '.repeat(5)}`)
    ])));
  for (let index = 0; index < 10; index++) {
    assistantContent = new FixtureNode('div', {}, '', [assistantContent]);
  }
  const turn = new FixtureNode('div', { 'data-turn-key': 'long-exchange' }, '', [
    new FixtureNode('div', {}, '', [
      new FixtureNode('div', { class: 'block-BQZwFn' }, '', [
        new FixtureNode('h4', { class: 'sr-only' }, 'You said:'),
        new FixtureNode('p', {}, 'LONG USER CONTENT')
      ]),
      new FixtureNode('div', { class: 'block-BQZwFn' }, '', [
        new FixtureNode('div', {}, '', [
          new FixtureNode('h4', { class: 'sr-only', 'data-conversation-role': 'assistant' }, 'ChatGPT said:'),
          new FixtureNode('div', { 'data-chatgpt-selection-message-id': 'long-message' }, '', [assistantContent])
        ])
      ])
    ])
  ]);
  const previousDocument = global.document;
  global.document = { body: turn, documentElement: turn, scrollingElement: turn };
  try {
    const records = SCRAPER.snapshotConversationTurn(turn);
    assert.equal(records.length, 2);
    assert.deepEqual(records.map(item => item.key), [
      'turn:long-exchange#user:0', 'message:long-message'
    ]);
    assert.equal(records[0].domScanTruncated, false);
    assert.equal(records[1].domScanTruncated, false);
    assert.match(records[1].content, /PARAGRAPH 179/);
  } finally {
    global.document = previousDocument;
  }
});

test('distinct selection message IDs survive reuse of a modern wrapper key', () => {
  const snapshot = (messageId, text) => {
    const turn = new FixtureNode('div', { 'data-turn-key': 'reused-wrapper' }, '', [
      new FixtureNode('div', {}, '', [
        new FixtureNode('h4', { class: 'sr-only' }, 'ChatGPT said:'),
        new FixtureNode('div', { 'data-chatgpt-selection-message-id': messageId }, text)
      ])
    ]);
    return SCRAPER.snapshotConversationTurn(turn);
  };
  const collected = new Map();
  const warnings = new Set();
  mergeMountedWindow(collected, snapshot('first-message', 'First independent response.'), warnings);
  mergeMountedWindow(collected, snapshot('second-message', 'Another unrelated response.'), warnings);
  mergeMountedWindow(collected, snapshot('first-message', 'First independent response.'), warnings);
  assert.equal(collected.size, 2);
  assert.deepEqual([...collected.values()].map(r => r.content), [
    'First independent response.', 'Another unrelated response.'
  ]);
  assert.equal(buildConflictReport([...collected.values()]).conflictingMessages, 0);
  assert.equal(warnings.size, 0);
  // A genuine replacement under the same message ID remains a conflict.
  mergeMountedWindow(collected, snapshot('first-message', 'Completely replaced content.'), warnings);
  assert.equal(collected.size, 2);
  assert.equal(buildConflictReport([...collected.values()]).conflictingMessages, 1);
});

test('an overlong selection message key does not fall back to a reused wrapper identity', () => {
  const turn = new FixtureNode('div', { 'data-turn-key': 'wrapper' }, '', [
    new FixtureNode('div', {}, '', [
      new FixtureNode('h4', { class: 'sr-only' }, 'ChatGPT said:'),
      new FixtureNode('div', { 'data-chatgpt-selection-message-id': 'x'.repeat(MAX_IDENTIFIER_BYTES) }, 'Body')
    ])
  ]);
  const [snapshot] = SCRAPER.snapshotConversationTurn(turn);
  assert.equal(snapshot.key, null);
  assert.equal(snapshot.identityState, 'overlong');
  assert.equal(snapshot.identityOverflow, true);
});

test('five modest mounted turns do not share one depleted enrichment scan budget', () => {
  const turns = Array.from({ length: 5 }, (_, index) => new FixtureNode('section', {
    'data-testid': `conversation-turn-${index}`,
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, '',
    Array.from({ length: 400 }, (_, paragraph) =>
      new FixtureNode('p', {}, '', [
        new FixtureNode('span', {}, `TURN ${index} PARAGRAPH ${paragraph} `)
      ])))]));
  const scroller = new FixtureNode('main', {}, '', turns);
  const body = new FixtureNode('body', {}, '', [scroller]);
  const html = new FixtureNode('html', {}, '', [body]);
  const doc = { body, documentElement: html, scrollingElement: html };
  scroller.ownerDocument = doc;
  scroller.isConnected = true;
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = doc;
  global.window = { innerHeight: 800 };
  try {
    const snapshot = SCRAPER.snapshotMountedWindow(10, scroller);
    assert.equal(snapshot.records.length, 5);
    assert.equal(snapshot.scopeScanTruncated, false);
    for (let index = 0; index < 5; index++) {
      const item = snapshot.records[index];
      assert.match(item.content, new RegExp(`TURN ${index} PARAGRAPH 399`));
      assert.equal(item.domScanTruncated, false);
      assert.equal(item.imageLimitReached, false);
      assert.equal(item.textLimitReached, false);
    }
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('five wrapped mounted turns share one inner conversation scroller', async () => {
  const wrappers = Array.from({ length: 5 }, (_, index) => {
    const turn = new FixtureNode('section', {
      'data-testid': `conversation-turn-${index}`,
      'data-turn': index % 2 ? 'assistant' : 'user'
    }, '', [new FixtureNode('div', { class: 'markdown' }, `WINDOW MESSAGE ${index}`)]);
    return new FixtureNode('div', {}, '', [turn]);
  });
  const conversationScroller = new FixtureNode('main', {}, '', wrappers);
  const body = new FixtureNode('body', {}, '', [conversationScroller]);
  const html = new FixtureNode('html', {}, '', [body]);
  const documentFixture = {
    body, documentElement: html, scrollingElement: html,
    title: 'Wrapped turns - ChatGPT'
  };
  conversationScroller.ownerDocument = documentFixture;
  conversationScroller.isConnected = true;
  conversationScroller.scrollTop = 0;
  conversationScroller.scrollHeight = 1000;
  conversationScroller.clientHeight = 500;
  conversationScroller.scrollTo = ({ top }) => { conversationScroller.scrollTop = top; };

  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = documentFixture;
  global.window = { innerHeight: 800 };
  try {
    const discovery = discoverActiveConversationSurface();
    assert.equal(discovery.ambiguous, false, discovery.reason);
    assert.equal(discovery.groups.length, 1);
    assert.equal(discovery.container, conversationScroller);
    const result = await SCRAPER.extract();
    assert.deepEqual(result.messages.map(message => message.content),
      ['WINDOW MESSAGE 0', 'WINDOW MESSAGE 1', 'WINDOW MESSAGE 2',
        'WINDOW MESSAGE 3', 'WINDOW MESSAGE 4']);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('uses the document scrolling element when body owns the measured range', () => {
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'DOCUMENT SCROLL MESSAGE')]);
  const conversation = new FixtureNode('main', {}, '', [turn]);
  const body = new FixtureNode('body', {}, '', [conversation]);
  const html = new FixtureNode('html', {}, '', [body]);
  const documentFixture = { body, documentElement: html, scrollingElement: html };
  body.scrollHeight = html.scrollHeight = 1400;
  body.clientHeight = html.clientHeight = 700;
  html.ownerDocument = documentFixture;
  html.isConnected = true;

  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = documentFixture;
  global.window = { innerHeight: 800 };
  try {
    const discovery = discoverActiveConversationSurface();
    assert.equal(discovery.ambiguous, false);
    assert.equal(discovery.container, html);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('a long single conversation does not become zero messages at 256 turns', () => {
  const turns = Array.from({ length: 300 }, (_, index) => new FixtureNode('section', {
    'data-testid': `conversation-turn-${index}`,
    'data-turn': index % 2 ? 'assistant' : 'user'
  }, '', [new FixtureNode('div', { class: 'markdown' }, `MESSAGE ${index}`),
    ...(index % 2 ? [new FixtureNode('button', {}, 'Thought for 2s')] : [])]));
  const conversationScroller = new FixtureNode('main', {}, '', turns);
  const body = new FixtureNode('body', {}, '', [conversationScroller]);
  const html = new FixtureNode('html', {}, '', [body]);
  const documentFixture = { body, documentElement: html, scrollingElement: html };
  conversationScroller.ownerDocument = documentFixture;
  conversationScroller.isConnected = true;
  conversationScroller.scrollHeight = 20000;
  conversationScroller.clientHeight = 800;

  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = documentFixture;
  global.window = { innerHeight: 800 };
  try {
    const discovery = discoverActiveConversationSurface();
    assert.equal(discovery.ambiguous, false, discovery.reason);
    assert.equal(discovery.container, conversationScroller);
    assert.equal(discovery.candidateCount, 300);
    const snapshot = SCRAPER.snapshotMountedWindow(1200, conversationScroller);
    assert.equal(snapshot.records.length, 300);
    assert.equal(snapshot.records.at(-1).content, 'MESSAGE 299');
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('excludes a data-active=false sibling surface and exports only the active surface', () => {
  const staleTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-99',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'STALE SIBLING TEXT')]);
  const staleSurface = new FixtureNode('div', { 'data-active': 'false' }, '', [staleTurn]);
  const currentTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'ACTIVE SURFACE TEXT')]);
  const activeSurface = new FixtureNode('div', { 'data-active': 'true' }, '', [currentTurn]);
  const fixture = makeSurfaceFixture([staleSurface, activeSurface], activeSurface);
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const discovery = discoverActiveConversationSurface();
    const snapshot = SCRAPER.snapshotMountedWindow(10);

    assert.equal(discovery.ambiguous, false);
    assert.equal(discovery.container, activeSurface);
    assert.deepEqual(snapshot.records.map(item => item.content), ['ACTIVE SURFACE TEXT']);
    assert.equal(JSON.stringify(snapshot.records).includes('STALE SIBLING TEXT'), false);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('production extract keeps stale sibling text out of the exported messages', async () => {
  const staleTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-99',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'STALE PRODUCTION TEXT')]);
  const staleSurface = new FixtureNode('div', { 'data-active': 'false' }, '', [staleTurn]);
  const activeTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'ACTIVE PRODUCTION TEXT')]);
  const activeSurface = new FixtureNode('div', { 'data-active': 'true' }, '', [activeTurn]);
  const fixture = makeSurfaceFixture([staleSurface, activeSurface], activeSurface);
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const result = await SCRAPER.extract();

    assert.deepEqual(result.messages.map(message => message.content), ['ACTIVE PRODUCTION TEXT']);
    assert.equal(JSON.stringify(result.messages).includes('STALE PRODUCTION TEXT'), false);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('finds the mounted conversation when unrelated page DOM exceeds the scan limit', async () => {
  const navigation = new FixtureNode('nav', {}, '',
    Array.from({ length: COLLECTION_LIMITS.maxDomScanNodes + 100 }, () => new FixtureNode('span')));
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'MOUNTED CONVERSATION TEXT')]);
  const activeSurface = new FixtureNode('div', { 'data-active': 'true' }, '', [navigation, turn]);
  const fixture = makeSurfaceFixture([activeSurface], activeSurface);
  fixture.document.querySelector = selector => fixture.body.querySelector(selector);
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const discovery = discoverActiveConversationSurface();
    assert.equal(discovery.ambiguous, false);
    assert.equal(discovery.container, activeSurface);
    assert.equal(discovery.candidateCount, 1);

    const result = await SCRAPER.extract();
    assert.deepEqual(result.messages.map(message => message.content), ['MOUNTED CONVERSATION TEXT']);
    assert.equal(result.metadata.warnings.some(warning => warning.includes('model discovery reached')), false);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('discovers a turn mounted beside body through the document selector', () => {
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'PORTAL CONVERSATION TEXT')]);
  const surface = new FixtureNode('div', { 'data-active': 'true' }, '', [turn]);
  const body = new FixtureNode('body');
  const html = new FixtureNode('html', {}, '', [body, surface]);
  const documentFixture = {
    body,
    documentElement: html,
    scrollingElement: surface,
    title: 'Portal fixture - ChatGPT',
    querySelectorAll(selector) { return html.querySelectorAll(selector); }
  };
  surface.ownerDocument = documentFixture;
  surface.isConnected = true;
  surface.scrollHeight = 1000;
  surface.clientHeight = 500;
  const discovery = discoverActiveConversationSurface({ document: documentFixture });
  assert.equal(discovery.ambiguous, false);
  assert.equal(discovery.candidateCount, 1);
  assert.equal(discovery.container, surface);
});

test('waits briefly for ChatGPT to mount turns after extraction starts', async () => {
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'LATE MOUNTED TEXT')]);
  const surface = new FixtureNode('div', { 'data-active': 'true' }, '', [turn]);
  const fixture = makeSurfaceFixture([surface], surface);
  fixture.body.children = [];
  surface.parentElement = null;
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const pending = SCRAPER.extract();
    setTimeout(() => fixture.body.appendChild(surface), 30);
    const result = await pending;
    assert.deepEqual(result.messages.map(message => message.content), ['LATE MOUNTED TEXT']);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('fails partial when two visible active conversation surfaces are plausible', async () => {
  const firstTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'FIRST ACTIVE TEXT')]);
  const secondTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-2',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'SECOND ACTIVE TEXT')]);
  const firstSurface = new FixtureNode('div', { 'data-active': 'true' }, '', [firstTurn]);
  const secondSurface = new FixtureNode('div', { 'data-active': 'true' }, '', [secondTurn]);
  const fixture = makeSurfaceFixture([firstSurface, secondSurface]);
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const discovery = discoverActiveConversationSurface();
    const snapshot = SCRAPER.snapshotMountedWindow(10);
    const result = await collectVirtualizedTurns(
      SCRAPER.makeVirtualizationAdapter(null),
      fastLimits({ maxIterations: 1, hydrationStablePasses: 0, hydrationMinSettleMs: 0 })
    );

    assert.equal(discovery.ambiguous, true);
    assert.equal(discovery.container, null);
    assert.equal(snapshot.records.length, 0);
    assert.equal(snapshot.scopeAmbiguous, true);
    assert.equal(result.records.length, 0);
    assert.equal(result.coverage.complete, false);
    assert.ok(result.warnings.some(warning => warning.includes('ambiguous')));
    assert.equal(JSON.stringify(result.records).includes('FIRST ACTIVE TEXT'), false);
    assert.equal(JSON.stringify(result.records).includes('SECOND ACTIVE TEXT'), false);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('production extract returns an honest partial contract for ambiguous surfaces', async () => {
  const firstTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'AMBIGUOUS FIRST TEXT')]);
  const secondTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-2',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'AMBIGUOUS SECOND TEXT')]);
  const firstSurface = new FixtureNode('div', { 'data-active': 'true' }, '', [firstTurn]);
  const secondSurface = new FixtureNode('div', { 'data-active': 'true' }, '', [secondTurn]);
  const fixture = makeSurfaceFixture([firstSurface, secondSurface]);
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const result = await SCRAPER.extract();

    assert.deepEqual(result.messages, []);
    assert.equal(result.metadata.coverage.complete, false);
    assert.equal(result.metadata.coverage.activeSurfaceAmbiguous, true);
    assert.ok(result.metadata.warnings.some(warning => warning.includes('ambiguous')));
    assert.equal(JSON.stringify(result.messages).includes('AMBIGUOUS'), false);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('bounds synchronous active-container turn enumeration at the window limit', () => {
  const turns = Array.from({ length: 5000 }, (_, index) => new FixtureNode('section', {
    'data-testid': `conversation-turn-${index + 1}`,
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, `bounded-${index}`)]));
  const activeContainer = new FixtureNode('div', {}, '', turns);
  activeContainer.isConnected = true;
  const snapshot = SCRAPER.snapshotMountedWindow(5, activeContainer);

  assert.equal(snapshot.membershipEstablished, true);
  assert.equal(snapshot.records.length, 5);
  assert.equal(snapshot.truncated, true);
});

test('an exact mounted-window limit is not reported as truncated', () => {
  const turns = Array.from({ length: 5 }, (_, index) => new FixtureNode('section', {
    'data-testid': `conversation-turn-${index}`,
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, `exact-${index}`)]));
  const activeContainer = new FixtureNode('div', {}, '', turns);
  activeContainer.isConnected = true;
  const snapshot = SCRAPER.snapshotMountedWindow(5, activeContainer);
  assert.equal(snapshot.records.length, 5);
  assert.equal(snapshot.truncated, false);
});

test('caps large DOM scans and deep membership without leaking hidden or stale text', () => {
  const hiddenTurns = Array.from({ length: 40 }, (_, index) => new FixtureNode('div', {
    hidden: '',
    'data-testid': `hidden-wrapper-${index}`
  }, `STALE HIDDEN TEXT ${index}`));
  const hiddenSurface = new FixtureNode('div', { 'data-active': 'false' }, '', hiddenTurns);
  const deepTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-7',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'DEEP CURRENT TEXT')]);
  let deepParent = deepTurn;
  for (let index = 0; index < 8; index++) {
    deepParent = new FixtureNode('div', {}, '', [deepParent]);
  }
  const activeSurface = new FixtureNode('div', { 'data-active': 'true' }, '', [hiddenSurface, deepParent]);
  const snapshot = SCRAPER.snapshotMountedWindow(5, activeSurface, {
    maxDomScanNodes: 12,
    maxDomScanDepth: 3
  });

  assert.equal(snapshot.records.some(item => item.content.includes('STALE HIDDEN TEXT')), false);
  assert.equal(snapshot.records.some(item => item.content.includes('DEEP CURRENT TEXT')), false);
  assert.ok(snapshot.scopeDepthCapped || snapshot.scopeNodeCapped || snapshot.truncated);
  assert.ok(snapshot.scanStats.scannedNodes <= 12);
});

test('fails closed when a bottom-scroll container is replaced and stays at top', async () => {
  const fixture = makeScrollFixture({
    top: 500,
    anchorTop: 100,
    replacementTop: 0,
    replacementAnchorTop: 100,
    stayAtTop: true
  });
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(fixture.initial);
    const original = adapter.captureOriginalState();
    fixture.replace();

    assert.throws(() => adapter.readScrollState(), /scroll container was replaced/);
    const restoration = await adapter.restoreOriginalState(original);

    assert.equal(restoration.restored, false);
    assert.equal(adapter.getScrollContainerStatus().replaced, true);
    assert.match(restoration.reason, /bottom-anchor-not-verified|anchor/);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('fails closed when a mid-scroll replacement cannot restore its logical anchor', async () => {
  const fixture = makeScrollFixture({
    top: 200,
    anchorTop: 120,
    replacementTop: 0,
    replacementAnchorTop: 0,
    stayAtTop: true
  });
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(fixture.initial);
    const original = adapter.captureOriginalState();
    fixture.replace();

    const restoration = await adapter.restoreOriginalState(original);

    assert.equal(restoration.restored, false);
    assert.equal(restoration.verified, false);
    assert.equal(adapter.getScrollContainerStatus().replaced, true);
    assert.match(restoration.reason, /anchor-relative-position-not-verified|anchor/);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('reports replacement traversal as warning and partial coverage', async () => {
  let reads = 0;
  const adapter = {
    now: () => 0,
    wait: async () => {},
    readScrollState: () => {
      reads++;
      if (reads > 1) throw new Error('active scroll container was replaced');
      return { top: 500, maxTop: 1000, clientHeight: 500 };
    },
    writeScrollTop() {},
    captureOriginalState: () => ({ top: 500, atBottom: false, anchorKey: 'message:anchor', anchorViewportTop: 100 }),
    restoreOriginalState: async () => ({ restored: false, verified: false, method: 'turn-anchor', reason: 'replacement stayed at top' }),
    snapshotWindow: () => ({ records: [record('anchor', 1, 'captured')], truncated: false }),
    getScrollContainerStatus: () => ({ replaced: reads > 1 })
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits());

  assert.equal(result.coverage.scrollContainerReplaced, true);
  assert.equal(result.coverage.restoration.restored, false);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.partial, true);
  assert.ok(result.warnings.some(warning => warning.includes('scroll container') && warning.includes('replaced')));
});

test('clamps all overrideable collection limits and exposes effective values', async () => {
  const requestedWindowLimits = [];
  const adapter = makeBoundaryAdapter(limit => {
    requestedWindowLimits.push(limit);
    return {
      records: Array.from({ length: 2000 }, (_, index) => record(`ceiling-${index}`, index, `ceiling-${index}`)),
      truncated: false
    };
  });
  const result = await collectVirtualizedTurns(adapter, {
    maxIterations: Number.MAX_SAFE_INTEGER,
    maxDurationMs: Number.MAX_SAFE_INTEGER,
    settleMs: Number.MAX_SAFE_INTEGER,
    hydrationPollMs: Number.MAX_SAFE_INTEGER,
    hydrationMinSettleMs: Number.MAX_SAFE_INTEGER,
    hydrationStablePasses: Number.MAX_SAFE_INTEGER,
    maxHydrationRetries: Number.MAX_SAFE_INTEGER,
    maxHydrationSettleMs: Number.MAX_SAFE_INTEGER,
    boundaryStablePasses: Number.MAX_SAFE_INTEGER,
    maxMountedTurnsPerWindow: Number.MAX_SAFE_INTEGER,
    maxWindowRecords: Number.MAX_SAFE_INTEGER,
    maxRecords: Number.MAX_SAFE_INTEGER,
    maxIdentityMatches: Number.MAX_SAFE_INTEGER,
    maxTopologyNodes: Number.MAX_SAFE_INTEGER,
    maxTopologyEdges: Number.MAX_SAFE_INTEGER,
    maxScrollStepPx: Number.MAX_SAFE_INTEGER,
    maxHydrationObservations: Number.MAX_SAFE_INTEGER
  });
  const limits = result.coverage.effectiveLimits;

  for (const key of Object.keys(COLLECTION_LIMITS)) {
    assert.ok(limits[key] <= COLLECTION_LIMITS[key], `${key} exceeded its ceiling`);
  }
  assert.equal(limits.maxIterations, COLLECTION_LIMITS.maxIterations);
  assert.equal(limits.maxDurationMs, COLLECTION_LIMITS.maxDurationMs);
  assert.equal(limits.maxRecords, COLLECTION_LIMITS.maxRecords);
  assert.equal(limits.maxWindowRecords, COLLECTION_LIMITS.maxWindowRecords);
  assert.equal(limits.maxTopologyNodes, COLLECTION_LIMITS.maxTopologyNodes);
  assert.equal(limits.maxTopologyEdges, COLLECTION_LIMITS.maxTopologyEdges);
  assert.ok(requestedWindowLimits.every(limit => limit <= COLLECTION_LIMITS.maxWindowRecords));
  assert.ok(result.records.length <= COLLECTION_LIMITS.maxRecords);
  assert.equal(result.coverage.maxIterations, limits.maxIterations);
  assert.equal(result.coverage.maxDurationMs, limits.maxDurationMs);
  assert.equal(result.coverage.maxHydrationObservations, limits.maxHydrationObservations);
});

test('distinguishes a genuinely empty initial window from later disappearance', async () => {
  const adapter = makeBoundaryAdapter(() => ({ records: [], truncated: false }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0,
    boundaryStablePasses: 2
  }));

  assert.equal(result.coverage.emptyWindowGapDetected, false);
  assert.ok(!result.warnings.some(warning => warning.includes('coverage gap')));
});

test('latches a later empty mounted window after an initially nonempty capture', async () => {
  let snapshots = 0;
  const adapter = makeBoundaryAdapter(() => {
    snapshots++;
    return snapshots === 1
      ? { records: [record('initial', 1, 'initial evidence')], truncated: false }
      : { records: [], truncated: false };
  });
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxIterations: 3,
    hydrationStablePasses: 2,
    maxHydrationRetries: 2,
    maxHydrationSettleMs: 10,
    boundaryStablePasses: 2
  }));

  assert.equal(result.records.length, 1);
  assert.equal(result.coverage.emptyWindowGapDetected, true);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.partial, true);
  assert.ok(result.warnings.some(warning => warning.includes('empty') && warning.includes('gap')));
});

test('ignores an unrelated visible portal thinking panel and does not hydrate the turn', () => {
  const stalePanel = new FixtureNode('div', {
    id: 'stale-thinking-panel',
    'data-testid': 'screen-threadFlyOut',
    'data-message-id': 'stale-message',
    'data-state': 'open'
  }, '', [new FixtureNode('div', { slot: 'content' },
    'This stale portal contains enough text to look like reasoning evidence.')]);
  const control = new FixtureNode('button', { 'aria-expanded': 'true' }, 'Thought for 9 seconds');
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-message-id': 'current-message',
    'data-turn': 'assistant'
  }, '', [control]);
  const body = new FixtureNode('body', {}, '', [stalePanel, turn]);
  const previousDocument = global.document;
  global.document = {
    body,
    documentElement: body,
    scrollingElement: body
  };
  try {
    const snapshot = SCRAPER.snapshotTurn(turn, 0);

    assert.equal(snapshot.thinking, null);
    assert.equal(snapshot.hydrationPending, true);
  } finally {
    global.document = previousDocument;
  }
});

test('accepts an already-rendered portal panel only with direct ownership and active evidence', () => {
  const ownedPanel = new FixtureNode('div', {
    id: 'owned-thinking-panel',
    'data-testid': 'screen-threadFlyOut',
    'data-message-id': 'current-message',
    'data-state': 'open'
  }, '', [new FixtureNode('div', { slot: 'content' },
    'The model compared the current turn evidence before selecting the answer.')]);
  const control = new FixtureNode('button', {
    id: 'thought-control',
    'aria-controls': 'owned-thinking-panel',
    'aria-expanded': 'true'
  }, 'Thought for 9 seconds');
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-message-id': 'current-message',
    'data-turn': 'assistant'
  }, '', [control]);
  const body = new FixtureNode('body', {}, '', [ownedPanel, turn]);
  const previousDocument = global.document;
  global.document = {
    body,
    documentElement: body,
    scrollingElement: body
  };
  try {
    const snapshot = SCRAPER.snapshotTurn(turn, 0);

    assert.match(snapshot.thinking, /compared the current turn evidence/);
    assert.equal(snapshot.hydrationPending, false);
  } finally {
    global.document = previousDocument;
  }
});

test('keeps a directly linked portal with unknown panel state pending', () => {
  const pendingPanel = new FixtureNode('div', {
    id: 'pending-thinking-panel',
    'data-testid': 'screen-threadFlyOut',
    'data-message-id': 'current-message'
  }, '', [new FixtureNode('div', { slot: 'content' },
    'This directly linked panel has stale unknown state and must not populate thinking.')]);
  const control = new FixtureNode('button', {
    id: 'pending-thought-control',
    'aria-controls': 'pending-thinking-panel',
    'aria-expanded': 'true'
  }, 'Thought for 9 seconds');
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-message-id': 'current-message',
    'data-turn': 'assistant'
  }, '', [control]);
  const body = new FixtureNode('body', {}, '', [pendingPanel, turn]);
  const previousDocument = global.document;
  global.document = { body, documentElement: body, scrollingElement: body };
  try {
    const snapshot = SCRAPER.snapshotTurn(turn, 0);

    assert.equal(snapshot.thinking, null);
    assert.equal(snapshot.hydrationPending, true);
  } finally {
    global.document = previousDocument;
  }
});

test('retains same-order records with conflicting concrete node identities', () => {
  const result = mergeOnce([
    record(null, 1, 'old node evidence', {
      key: 'turn:conversation-turn-1',
      stableKey: 'turn:conversation-turn-1',
      nodeIdentity: 'node-old'
    }),
    record('new-message', 1, 'new node evidence', { nodeIdentity: 'node-new' })
  ]);

  assert.equal(result.collected.size, 2);
  assert.deepEqual(Array.from(result.collected.values()).map(item => item.content), [
    'old node evidence', 'new node evidence'
  ]);
  assert.ok(Array.from(result.warnings).some(warning =>
    warning.includes('node identity') && warning.includes('partial')));
});

test('latches valid-to-prefixed-overflow transitions and separates multiple overlong identities', async () => {
  const overflowValue = 'p'.repeat(MAX_IDENTIFIER_BYTES - 'message:'.length + 1);
  const transition = mergeOnce([
    record('valid-transition', 1, 'initial evidence'),
    {
      messageId: overflowValue,
      order: 1,
      role: 'assistant',
      content: 'later evidence',
      images: []
    }
  ]);
  assert.equal(transition.collected.size, 1);
  assert.ok(Array.from(transition.warnings).some(warning =>
    warning.includes('overlong') && warning.includes('prefixed')));

  const overlongA = 'a'.repeat(MAX_IDENTIFIER_BYTES + 1);
  const overlongB = 'b'.repeat(MAX_IDENTIFIER_BYTES + 1);
  const separate = mergeOnce([
    { messageId: overlongA, order: 1, role: 'assistant', content: 'first', images: [] },
    { messageId: overlongB, order: 1, role: 'assistant', content: 'second', images: [] }
  ]);
  assert.equal(separate.collected.size, 2);
  assert.notEqual(...Array.from(separate.collected.keys()));
  assert.ok(Array.from(separate.collected.values()).every(item => !item.stableKey));
  assert.ok(!JSON.stringify(Array.from(separate.collected.values())).includes(overlongA.slice(64)));

  let snapshots = 0;
  const adapter = makeBoundaryAdapter(() => {
    snapshots++;
    return snapshots === 1
      ? { records: [record('valid-transition', 1, 'initial evidence')], truncated: false }
      : { records: [{ messageId: overflowValue, order: 1, role: 'assistant', content: 'later evidence', images: [] }], truncated: false };
  });
  const collected = await collectVirtualizedTurns(adapter, fastLimits({
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0,
    maxIterations: 2,
    boundaryStablePasses: 2
  }));
  assert.equal(collected.coverage.identityOverflow, true);
  assert.equal(collected.coverage.complete, false);
});

test('restores a mid-scroll anchor from the original target after layout reflow', async () => {
  const fixture = makeScrollFixture({
    top: 200,
    anchorTop: 120,
    replacementTop: 0,
    replacementAnchorTop: 120,
    stayAtTop: false
  });
  const writes = [];
  let writeCount = 0;
  fixture.initial.scrollTo = ({ top }) => {
    writes.push(top);
    fixture.initial.scrollTop = top;
    writeCount++;
    if (writeCount === 1) fixture.turn.rect = { top: 170, bottom: 270 };
    else if (top === 250) fixture.turn.rect = { top: 120, bottom: 220 };
  };
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(fixture.initial);
    const original = adapter.captureOriginalState();
    fixture.initial.scrollTop = 140;

    const restoration = await adapter.restoreOriginalState(original);

    assert.equal(restoration.restored, true);
    assert.equal(restoration.verified, true);
    assert.ok(writes.includes(250));
    assert.ok(!writes.includes(190));
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('traverses and restores a column-reverse ChatGPT scroll container', async () => {
  const fixture = makeScrollFixture({
    top: 0,
    anchorTop: 120,
    replacementTop: 0,
    replacementAnchorTop: 120,
    stayAtTop: false
  });
  const writes = [];
  fixture.initial.scrollTo = ({ top }) => {
    writes.push(top);
    fixture.initial.scrollTop = top;
  };
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = {
    innerHeight: 800,
    getComputedStyle: () => ({ flexDirection: 'column-reverse' })
  };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(fixture.initial);
    assert.deepEqual(adapter.readScrollState(), { top: 500, maxTop: 500, clientHeight: 500, rawTop: 0 });
    const windows = () => {
      const raw = fixture.initial.scrollTop;
      const records = raw <= -350
        ? [record('1', 1, 'oldest'), record('2', 2, 'second')]
        : raw <= -150
          ? [record('2', 2, 'second'), record('3', 3, 'third')]
          : [record('3', 3, 'third'), record('4', 4, 'newest')];
      return { records, truncated: false };
    };
    adapter.wait = async () => {};
    adapter.snapshotWindow = windows;
    adapter.snapshotWindowAsync = async () => windows();

    const result = await collectVirtualizedTurns(adapter, fastLimits({ maxScrollStepPx: 250 }));

    assert.deepEqual(result.records.map(item => item.content),
      ['oldest', 'second', 'third', 'newest']);
    assert.equal(result.coverage.topReached, true);
    assert.equal(result.coverage.bottomReached, true);
    assert.ok(writes.includes(-500), 'oldest boundary uses negative raw scrollTop');
    assert.ok(writes.includes(0), 'newest boundary and restoration use raw scrollTop 0');
    assert.equal(fixture.initial.scrollTop, 0);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('jumps only across contiguous mounted ChatGPT turns captured in the preceding snapshot', () => {
  const viewport = { top: 0, bottom: 1173 };
  const rects = [
    { top: -19114, bottom: -11866 },
    { top: -11860, bottom: -2762 },
    { top: -2756, bottom: 1016 }
  ];
  const scroller = {
    isConnected: true,
    classList: { contains: name => name === 'thread-scroll-container' },
    getBoundingClientRect: () => viewport,
    scrollTop: 0,
    scrollHeight: 104055,
    clientHeight: 1173,
    querySelectorAll: selector => selector === '[data-turn-key]' ? turns : [],
    scrollTo: ({ top }) => { scroller.scrollTop = top; }
  };
  const turns = rects.map((rect, index) => ({
    getAttribute: name => name === 'data-turn-key' ? `exchange-${index}` : null,
    getBoundingClientRect: () => rect,
    closest: () => scroller
  }));
  const doc = { documentElement: { children: [] }, scrollingElement: scroller };
  scroller.ownerDocument = doc;
  const previousDocument = global.document;
  global.document = doc;
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(scroller);
    const captured = new Set(turns.map((_, index) => `turn:exchange-${index}`));
    const step = adapter.suggestVerifiedScrollStep('upward', captured);
    assert.ok(step > 19000 && step <= COLLECTION_LIMITS.maxScrollStepPx);
    assert.equal(adapter.suggestVerifiedScrollStep('upward', new Set(['turn:exchange-2'])), 0);
    rects[1].top = -10000;
    assert.equal(adapter.suggestVerifiedScrollStep('upward', captured), 0);
  } finally {
    global.document = previousDocument;
  }
});

test('restores a mid-thread anchor in column-reverse coordinates', async () => {
  const fixture = makeScrollFixture({
    top: -250,
    anchorTop: 120,
    replacementTop: 0,
    replacementAnchorTop: 120,
    stayAtTop: false
  });
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = {
    innerHeight: 800,
    getComputedStyle: () => ({ flexDirection: 'column-reverse' })
  };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(fixture.initial);
    const original = adapter.captureOriginalState();
    assert.equal(original.top, 250);
    assert.equal(original.atBottom, false);
    adapter.writeScrollTop(100);
    assert.equal(fixture.initial.scrollTop, -400);

    const restoration = await adapter.restoreOriginalState(original, { wait: async () => true });

    assert.equal(restoration.restored, true);
    assert.equal(restoration.verified, true);
    assert.equal(fixture.initial.scrollTop, -250);
    assert.equal(adapter.readScrollState().top, 250);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('restores the reverse-scroll viewport after traversal exhausts its time budget', async () => {
  const fixture = makeScrollFixture({
    top: 0,
    anchorTop: 120,
    replacementTop: 0,
    replacementAnchorTop: 120,
    stayAtTop: false
  });
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = {
    innerHeight: 800,
    getComputedStyle: () => ({ flexDirection: 'column-reverse' })
  };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(fixture.initial);
    let clock = 0;
    adapter.now = () => clock;
    adapter.wait = async ms => { clock += ms; };
    const window = () => ({ records: [record('mounted', 1, 'mounted content')], truncated: false });
    adapter.snapshotWindow = window;
    adapter.snapshotWindowAsync = async () => window();

    const result = await collectVirtualizedTurns(adapter, fastLimits({
      maxDurationMs: 100,
      settleMs: 200,
      hydrationStablePasses: 0,
      hydrationMinSettleMs: 0,
      maxHydrationRetries: 0
    }));

    assert.equal(result.coverage.timeBoundExceeded, true);
    assert.equal(result.coverage.restoration.restored, true);
    assert.equal(fixture.initial.scrollTop, 0);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('sortCollectedTurns enforces the absolute 1200-record ceiling and limit state', () => {
  const state = { maxRecords: 1300, edges: new Map() };
  const records = Array.from({ length: 1300 }, (_, index) => ({
    key: `record-${index}`,
    order: index,
    discoverySequence: index
  }));

  const sorted = sortCollectedTurns(records, state, { maxRecords: 1300 });

  assert.equal(sorted.length, COLLECTION_LIMITS.maxRecords);
  assert.equal(state.maxRecords, COLLECTION_LIMITS.maxRecords);
  assert.equal(state.recordLimitReached, true);
  assert.equal(state.indeterminate, true);
});

test('bounds image URL and file identifiers while preserving valid media URLs', () => {
  const hugeUrl = 'https://cdn.test/' + 'u'.repeat(MAX_IDENTIFIER_BYTES);
  const hugeFileId = 'f'.repeat(MAX_IDENTIFIER_BYTES + 1);
  const validUrl = 'https://cdn.test/valid-image.png';
  const result = mergeOnce([record('image-bounds', 1, 'image evidence', {
    images: [
      { url: hugeUrl, fileId: 'valid-file', type: 'generated' },
      { url: validUrl, fileId: hugeFileId, type: 'uploaded' }
    ]
  })]);
  const images = result.collected.get('message:image-bounds').images;

  assert.equal(images[0].url, undefined);
  assert.equal(images[0].fileId, 'valid-file');
  assert.equal(images[1].url, validUrl);
  assert.equal(images[1].fileId, undefined);
  assert.equal(result.collected.get('message:image-bounds').imageIdentifierOverflow, true);
  assert.ok(images.every(image => image.imageIdentityState === 'indeterminate'));
  assert.ok(!JSON.stringify(images).includes(hugeUrl.slice(64)));
  assert.ok(!JSON.stringify(images).includes(hugeFileId.slice(64)));
  assert.ok(Array.from(result.warnings).some(warning =>
    warning.includes('image') && warning.includes('8 KiB')));

  const hugeImageNode = new FixtureNode('img', {
    alt: 'Generated image',
    src: hugeUrl
  });
  const validImageNode = new FixtureNode('img', {
    alt: 'Uploaded image',
    src: validUrl
  });
  const turn = new FixtureNode('section', {}, '', [hugeImageNode, validImageNode]);
  const snapshotImages = SCRAPER.snapshotImages(turn);
  assert.equal(snapshotImages[0].url, undefined);
  assert.equal(snapshotImages[1].url, validUrl);
  assert.ok(!JSON.stringify(snapshotImages).includes(hugeUrl.slice(64)));
});

test('does not claim completeness after a collapsed scroll range without progress', async () => {
  let reads = 0;
  const adapter = {
    now: () => 0,
    wait: async () => {},
    readScrollState: () => {
      reads++;
      return reads === 1
        ? { top: 0, maxTop: 1000, clientHeight: 500 }
        : { top: 0, maxTop: 0, clientHeight: 500 };
    },
    writeScrollTop() {},
    captureOriginalState: () => ({
      top: 0,
      atBottom: false,
      anchorKey: 'message:collapsed',
      anchorViewportTop: 0
    }),
    restoreOriginalState: async () => ({
      restored: true,
      verified: true,
      method: 'turn-anchor',
      finalTop: 0
    }),
    snapshotWindow: () => ({
      records: [record('collapsed', 1, 'one record')],
      truncated: false
    })
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxIterations: 5,
    boundaryStablePasses: 2
  }));

  assert.equal(result.records.length, 1);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.partial, true);
  assert.equal(result.coverage.boundaryProofInvalidated, true);
  assert.ok(result.warnings.some(warning =>
    warning.includes('scroll-range collapse') && warning.includes('inconclusive')));
  const trace = result.traversalReport;
  assert.equal(trace.boundaryProofInvalidated, true);
  assert.equal(trace.oldestVerified, false);
  assert.equal(trace.rows.at(-1).beforeRange, 1000);
  assert.equal(trace.rows.at(-1).afterRange, 0);
  assert.equal(trace.rows.at(-1).requestedTop, null);
});

test('re-probes a positive oldest-edge contraction with a retreat, observed return, and fresh quiet period', async () => {
  let top = 0;
  let range = 1000;
  let scrollReads = 0;
  let now = 0;
  let returnAt = null;
  const writes = [];
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => {
      scrollReads++;
      if (scrollReads === 4) range = 800;
      return { top, maxTop: range, clientHeight: 500 };
    },
    writeScrollTop: requested => {
      writes.push(requested);
      if (top > 0 && requested === 0 && returnAt === null) returnAt = now;
      top = Math.min(requested, range);
    },
    captureOriginalState: () => ({ top: 0, atBottom: false, anchorKey: 'turn:known' }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'turn-anchor', finalTop: 0 }),
    snapshotWindow: () => ({ records: [record('known', 1, 'stable mounted content')], truncated: false,
      membershipEstablished: true })
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxScrollStepPx: 400,
    maxProgressIdleMs: 1000,
    oldestBoundaryQuietMs: 20,
    boundaryStablePasses: 2
  }));

  assert.deepEqual(writes.slice(0, 2), [400, 0]);
  assert.equal(returnAt === null, false);
  assert.ok(now >= returnAt + 20, 'oldest boundary needs a fresh quiet interval after verified return');
  assert.equal(result.coverage.topReached, true);
  assert.equal(result.coverage.boundaryProofInvalidated, false);
  assert.equal(result.coverage.complete, true);
});

test('positive oldest-edge re-probe stays partial when retreat or return is ignored', async () => {
  for (const ignoredWrite of [
    'retreat', 'return', 'changing-return', 'pending-return',
    'unverified-return', 'truncated-return'
  ]) {
    let top = 0;
    let range = 1000;
    let scrollReads = 0;
    let writes = 0;
    let now = 0;
    let returnStarted = false;
    const adapter = {
      now: () => now,
      wait: async ms => { now += ms; },
      readScrollState: () => {
        scrollReads++;
        if (scrollReads === 4) range = 800;
        return { top, maxTop: range, clientHeight: 500 };
      },
      writeScrollTop: requested => {
        writes++;
        if (writes === 1 && ignoredWrite === 'retreat') return;
        if (writes >= 2 && ignoredWrite === 'return' && top > 0 && requested === 0) return;
        if (top > 0 && requested === 0) {
          returnStarted = true;
          if (ignoredWrite === 'changing-return') range = 900;
        }
        top = Math.min(requested, range);
      },
      captureOriginalState: () => ({ top: 0, atBottom: false, anchorKey: 'turn:known' }),
      restoreOriginalState: async () => ({ restored: true, verified: true, method: 'turn-anchor', finalTop: 0 }),
      snapshotWindow: () => {
        const records = [record('known', 1, 'stable mounted content')];
        if (returnStarted && ignoredWrite === 'pending-return') {
          records.push(record('pending', 2, 'pending mounted content', { hydrationPending: true }));
        }
        return {
          records,
          truncated: returnStarted && ignoredWrite === 'truncated-return',
          membershipEstablished: !(returnStarted && ignoredWrite === 'unverified-return')
        };
      }
    };

    const result = await collectVirtualizedTurns(adapter, fastLimits({
      maxIterations: 100,
      maxScrollStepPx: 400,
      maxProgressIdleMs: 1000,
      oldestBoundaryQuietMs: 20,
      boundaryStablePasses: 2
    }));

    assert.equal(result.coverage.topReached, false, ignoredWrite);
    assert.equal(result.coverage.boundaryProofInvalidated, true, ignoredWrite);
    assert.equal(result.coverage.complete, false, ignoredWrite);
    if (['changing-return', 'pending-return', 'unverified-return', 'truncated-return'].includes(ignoredWrite)) {
      assert.equal(returnStarted, true, ignoredWrite);
    }
    if (ignoredWrite === 'changing-return') assert.equal(range, 900);
  }
});

test('collects downward records after bounded content settling without claiming the oldest boundary', async () => {
  let top = 0;
  let range = 1000;
  let scrollReads = 0;
  let now = 0;
  let retreatWrites = 0;
  let downwardWrites = 0;
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => {
      scrollReads++;
      if (scrollReads === 4) range = 800;
      return { top, maxTop: range, clientHeight: 500 };
    },
    writeScrollTop: requested => {
      if (requested === 400 && top === 0) retreatWrites++;
      if (requested > top) downwardWrites++;
      top = Math.min(requested, range);
    },
    captureOriginalState: () => ({ top: 0, atBottom: false, anchorKey: 'turn:known' }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'turn-anchor', finalTop: 0 }),
    snapshotWindow: () => {
      if (top === 400) return {
        records: [record('known', 1, 'known response'),
          record('pending', 2, 'still hydrating', { hydrationPending: true })],
        truncated: false, membershipEstablished: true
      };
      if (top >= 800) return {
        records: [record('known', 1, 'known response'), record('later', 2, 'later mounted response')],
        truncated: false, membershipEstablished: true
      };
      return { records: [record('known', 1, 'known response')], truncated: false, membershipEstablished: true };
    }
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxIterations: 20,
    maxProgressIdleMs: 1000,
    boundaryStablePasses: 2
  }));

  assert.equal(retreatWrites, 1);
  assert.ok(downwardWrites > 0, 'safe partial exit should continue collecting the newest mounted window');
  assert.ok(result.records.some(item => item.content === 'later mounted response'));
  assert.equal(result.coverage.topReached, false);
  assert.equal(result.coverage.bottomReached, true);
  assert.equal(result.coverage.boundaryProofInvalidated, true);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.warnings.some(warning => warning.includes('(content-pending)')));
});

test('waits for a ready retreat before the stable-range return can restore oldest-boundary proof', async () => {
  let top = 0;
  let range = 1000;
  let scrollReads = 0;
  let retreatReads = 0;
  let readyRetreatObserved = false;
  let now = 0;
  const writes = [];
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => {
      scrollReads++;
      if (scrollReads === 4) range = 800;
      return { top, maxTop: range, clientHeight: 500 };
    },
    writeScrollTop: requested => { writes.push(requested); top = Math.min(requested, range); },
    captureOriginalState: () => ({ top: 0, atBottom: false, anchorKey: 'turn:known' }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'turn-anchor', finalTop: 0 }),
    snapshotWindow: () => {
      if (top === 400) {
        if (retreatReads++ < 6) return {
          records: [record('known', 1, 'known response'),
            record('pending', 2, 'settling response', { hydrationPending: true })],
          truncated: false, membershipEstablished: true
        };
        readyRetreatObserved = true;
        return {
          records: [record('older', 0, 'newly mounted older history'), record('known', 1, 'known response')],
          truncated: false, membershipEstablished: true
        };
      }
      if (top === 0 && readyRetreatObserved) return {
        records: [record('older', 0, 'newly mounted older history'), record('known', 1, 'known response')],
        truncated: false, membershipEstablished: true
      };
      return { records: [record('known', 1, 'known response')], truncated: false, membershipEstablished: true };
    }
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxIterations: 30,
    maxProgressIdleMs: 1000,
    boundaryStablePasses: 2
  }));

  assert.deepEqual(writes.slice(0, 2), [400, 0]);
  assert.ok(retreatReads > 6, 'the content must become ready only during stationary retreat settling');
  assert.equal(readyRetreatObserved, true);
  assert.equal(result.coverage.topReached, true);
  assert.equal(result.coverage.boundaryProofInvalidated, false);
  assert.equal(result.coverage.complete, false, 'the earlier unresolved observation remains fail-closed');
  assert.ok(result.records.some(item => item.content === 'newly mounted older history'));
});

test('stationary retreat reads do not renew the progress-idle allowance', async () => {
  let top = 0;
  let range = 1000;
  let scrollReads = 0;
  let now = 0;
  let retreatWrites = 0;
  let retreatStationarySnapshots = 0;
  let retreatStarted = false;
  let downWrites = 0;
  const adapter = {
    now: () => now,
    wait: async ms => { now += ms; },
    readScrollState: () => {
      scrollReads++;
      if (scrollReads === 4) range = 800;
      return { top, maxTop: range, clientHeight: 500 };
    },
    writeScrollTop: requested => {
      if (requested === 400 && top === 0) {
        retreatWrites++;
        retreatStarted = true;
      } else if (retreatStarted && requested > top) {
        downWrites++;
      }
      top = Math.min(requested, range);
    },
    captureOriginalState: () => ({ top: 0, atBottom: false, anchorKey: 'turn:known' }),
    restoreOriginalState: async () => ({ restored: true, verified: true, method: 'turn-anchor', finalTop: 0 }),
    snapshotWindow: () => {
      if (top === 400) {
        retreatStationarySnapshots++;
        if (retreatStationarySnapshots > 1) now += 5;
      }
      return top === 400 ? ({
        records: [record('known', 1, 'known response'), record('older-placeholder', 2, '')],
        truncated: false, membershipEstablished: true
      }) : ({
        records: [record('known', 1, 'known response')], truncated: false, membershipEstablished: true
      });
    }
  };

  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxIterations: 30,
    maxDurationMs: 1000,
    maxProgressIdleMs: 35,
    settleMs: 10,
    maxHydrationRetries: 2,
    maxHydrationSettleMs: 2,
    boundaryStablePasses: 10
  }));

  assert.equal(retreatWrites, 1, 'the positive contraction must reach the retreat stage');
  assert.ok(retreatStationarySnapshots > 1, 'pending retreat content must be observed repeatedly');
  assert.equal(result.coverage.progressIdleExceeded, true);
  assert.equal(result.coverage.topReached, false);
  assert.equal(result.coverage.complete, false);
  assert.equal(downWrites, 0, 'exhausted idle budget must not start the downward pass');
});

test('unsafe retreat geometry, ownership, gaps, and truncation never take the partial downward exit', async () => {
  for (const mode of ['collapse', 'surface', 'gap', 'truncated']) {
    let top = 0;
    let range = 1000;
    let scrollReads = 0;
    let downwardWrites = 0;
    let retreatSeen = false;
    const adapter = {
      readScrollState: () => {
        scrollReads++;
        if (scrollReads === 4) range = 800;
        return { top, maxTop: range, clientHeight: 500 };
      },
      writeScrollTop: requested => {
        if (requested === 400 && top === 0) retreatSeen = true;
        else if (retreatSeen && requested > top) downwardWrites++;
        if (mode === 'collapse' && requested === 400) range = 0;
        else top = Math.min(requested, range);
      },
      getScrollContainerStatus: () => ({ replacementCount: mode === 'surface' && top > 0 ? 1 : 0 }),
      captureOriginalState: () => ({ top: 0, atBottom: false, anchorKey: 'turn:known' }),
      restoreOriginalState: async () => ({ restored: true, verified: true, method: 'turn-anchor', finalTop: 0 }),
      snapshotWindow: () => {
        const atRetreat = top > 0;
        return {
          records: mode === 'gap' && atRetreat ? [] : [record('known', 1, 'known response')],
          truncated: mode === 'truncated' && atRetreat,
          membershipEstablished: true
        };
      }
    };

    const result = await collectVirtualizedTurns(adapter, fastLimits({
      maxIterations: 20, maxProgressIdleMs: 1000, boundaryStablePasses: 2
    }));

    assert.equal(result.coverage.topReached, false, mode);
    assert.equal(result.coverage.complete, false, mode);
    assert.equal(downwardWrites, 0, mode);
    assert.equal(result.coverage.boundaryProofInvalidated, true, mode);
  }
});

test('traversal report retains bounded numeric evidence without conversation text or identifiers', async () => {
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('PRIVATE-ID', 1, 'PRIVATE CONTENT')], truncated: false
  }));
  adapter.readScrollState = () => ({ top: 500, maxTop: 1000, rawTop: -500, clientHeight: 500 });
  const result = await collectVirtualizedTurns(adapter, fastLimits({ maxIterations: 45 }));
  const report = result.traversalReport;
  assert.equal(report.rows.length, 32);
  assert.equal(report.rowsOmitted, 13);
  assert.equal(report.iterationBoundReached, true);
  assert.equal(report.records, 1);
  assert.equal(report.rows.at(-1).beforeRawTop, -500);
  assert.equal(report.rows.at(-1).requestedTop, 100);
  assert.equal(report.rows.at(-1).afterTop, 500);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE|message:/);
});

test('latches an empty window after hydration recovery', async () => {
  let snapshots = 0;
  const adapter = makeBoundaryAdapter(() => {
    snapshots++;
    if (snapshots === 1) return { records: [], truncated: false };
    if (snapshots === 2) return { records: [record('recovered', 1, 'hydrated')], truncated: false };
    return { records: [], truncated: false };
  });

  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxHydrationRetries: 3,
    maxHydrationSettleMs: 10,
    boundaryStablePasses: 2
  }));

  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].content, 'hydrated');
  assert.equal(result.coverage.emptyWindowGapDetected, true);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.partial, true);
  assert.ok(result.warnings.some(warning =>
    warning.includes('nonempty evidence') && warning.includes('gap')));
});

test('rejects same-key anchor replacement without node identity evidence', async () => {
  const body = {};
  const documentFixture = {
    body,
    documentElement: {},
    scrollingElement: null,
    querySelectorAll: () => [currentTurn]
  };
  const initial = {
    isConnected: true,
    ownerDocument: documentFixture,
    parentElement: body,
    scrollTop: 200,
    scrollHeight: 1000,
    clientHeight: 500,
    contains: node => node === currentTurn,
    querySelectorAll: () => [currentTurn],
    scrollTo: ({ top }) => { initial.scrollTop = top; }
  };
  const replacement = {
    isConnected: true,
    ownerDocument: documentFixture,
    parentElement: body,
    scrollTop: 0,
    scrollHeight: 1000,
    clientHeight: 500,
    contains: node => node === currentTurn,
    querySelectorAll: () => [currentTurn],
    scrollTo: ({ top }) => { replacement.scrollTop = top; }
  };
  let currentTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  });
  currentTurn.parentElement = initial;
  currentTurn.rect = { top: 100, bottom: 200 };
  documentFixture.scrollingElement = initial;
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = documentFixture;
  global.window = { innerHeight: 800 };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(initial);
    const original = adapter.captureOriginalState();

    initial.isConnected = false;
    currentTurn = new FixtureNode('section', {
      'data-testid': 'conversation-turn-1',
      'data-turn': 'assistant'
    });
    currentTurn.parentElement = replacement;
    currentTurn.rect = { top: 100, bottom: 200 };
    documentFixture.scrollingElement = replacement;

    const restoration = await adapter.restoreOriginalState(original);

    assert.equal(restoration.restored, false);
    assert.equal(restoration.verified, false);
    assert.match(restoration.reason, /anchor/);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('preserves an existing stronger-key owner during same-order and distinct-order upgrades', () => {
  for (const ownerOrder of [1, 2]) {
    const result = mergeOnce([
      record(null, 1, 'A original', {
        key: 'turn:old',
        stableKey: 'turn:old',
        nodeIdentity: 'node-a'
      }),
      record('new', ownerOrder, 'B owner', { nodeIdentity: 'node-b' }),
      record('new', 1, 'A original upgraded', { nodeIdentity: 'node-a' })
    ]);
    const values = Array.from(result.collected.values());

    assert.equal(result.collected.size, 2);
    assert.equal(result.collected.get('message:new').content, 'B owner');
    assert.ok(values.some(item => item.content === 'A original upgraded'));
    assert.ok(Array.from(result.collected.keys()).some(key =>
      key.startsWith('message:new#occurrence-')));
    assert.ok(Array.from(result.warnings).some(warning =>
      warning.includes('existing owner survives')));
  }
});

test('stores hydration merge results as bounded arrays with count and truncation state', async () => {
  const history = Array.from({ length: 100 }, (_, index) => ({
    discoverySequence: index,
    content: `history-${index}`,
    thinking: null,
    pending: { known: false, pending: false },
    images: [],
    source: { observation: index }
  }));
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('history-shape', 1, 'latest', { hydrationObservations: history })],
    truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0,
    maxHydrationObservations: Number.MAX_SAFE_INTEGER
  }));
  const hydrated = result.records[0];

  assert.ok(Array.isArray(hydrated.hydrationObservations));
  assert.equal(hydrated.hydrationObservations.length, COLLECTION_LIMITS.maxHydrationObservations);
  assert.ok(hydrated.hydrationObservationCount >= history.length);
  assert.equal(hydrated.hydrationHistoryTruncated, true);
  assert.equal(result.coverage.effectiveLimits.maxHydrationObservations,
    COLLECTION_LIMITS.maxHydrationObservations);
  assert.ok(result.coverage.hydrationObservationTruncatedCount > 0);
  assert.ok(result.warnings.some(warning =>
    warning.includes('observations') && warning.includes('not processed')));
});

test('rejects a portal whose turn namespace or node identity conflicts', () => {
  const stalePanel = new FixtureNode('div', {
    id: 'stale-thinking-panel',
    'data-testid': 'screen-threadFlyOut',
    'data-turn-id': 'abc',
    'data-node-id': 'node-stale',
    'data-state': 'open'
  }, '', [new FixtureNode('div', { slot: 'content' },
    'This stale panel contains enough text to look like reasoning evidence.')]);
  const control = new FixtureNode('button', { 'aria-expanded': 'true' }, 'Thought for 9 seconds');
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-message-id': 'abc',
    'data-node-id': 'node-current',
    'data-turn': 'assistant'
  }, '', [control]);
  const body = new FixtureNode('body', {}, '', [stalePanel, turn]);
  const previousDocument = global.document;
  global.document = {
    body,
    documentElement: body,
    scrollingElement: body
  };
  try {
    const snapshot = SCRAPER.snapshotTurn(turn, 0);

    assert.equal(snapshot.thinking, null);
    assert.equal(snapshot.hydrationPending, true);
  } finally {
    global.document = previousDocument;
  }
});

test('bounds images, hydration inputs, and conflict snapshots per record', async () => {
  const images = Array.from({ length: 200 }, (_, index) => ({
    url: `https://cdn.test/stress-${index}.png`,
    fileId: `stress-file-${index}`
  }));
  const history = Array.from({ length: 100 }, (_, index) => ({
    discoverySequence: index,
    content: `hydration-${index}`,
    thinking: null,
    pending: { known: false, pending: false },
    images: [],
    source: { index }
  }));
  const conflicts = Array.from({ length: 100 }, (_, index) => ({
    key: `conflict-${index}`,
    order: index,
    content: `conflict-${index}`,
    images: []
  }));
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('stress-retention', 1, 'stress', {
      images,
      hydrationObservations: history,
      conflictSnapshots: conflicts
    })],
    truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0,
    maxHydrationObservations: Number.MAX_SAFE_INTEGER,
    maxImagesPerRecord: Number.MAX_SAFE_INTEGER,
    maxConflictSnapshots: Number.MAX_SAFE_INTEGER
  }));
  const retained = result.records[0];

  assert.ok(retained.images.length <= COLLECTION_LIMITS.maxImagesPerRecord);
  assert.ok(retained.hydrationObservations.length <= COLLECTION_LIMITS.maxHydrationObservations);
  assert.ok(retained.conflictSnapshots.length <= COLLECTION_LIMITS.maxConflictSnapshots);
  assert.equal(result.coverage.effectiveLimits.maxImagesPerRecord,
    COLLECTION_LIMITS.maxImagesPerRecord);
  assert.equal(result.coverage.effectiveLimits.maxConflictSnapshots,
    COLLECTION_LIMITS.maxConflictSnapshots);
  assert.equal(result.coverage.imageLimitReached, true);
  assert.equal(result.coverage.conflictSnapshotLimitReached, true);
  assert.equal(result.coverage.hydrationHistoryTruncated, true);
  assert.ok(result.coverage.imageTruncatedCount > 0);
  assert.ok(result.coverage.conflictSnapshotTruncatedCount > 0);
  assert.ok(result.warnings.some(warning => warning.includes('image retention limit')));
  assert.ok(result.warnings.some(warning => warning.includes('conflict snapshot limit')));
});

test('fails closed when visible non-scrollable roots share the body scroll surface', async () => {
  const firstTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'BODY ROOT ONE STALE TEXT')]);
  const secondTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-2',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'BODY ROOT TWO OTHER TEXT')]);
  const firstRoot = new FixtureNode('div', {}, '', [firstTurn]);
  const secondRoot = new FixtureNode('div', {}, '', [secondTurn]);
  const fixture = makeSurfaceFixture([firstRoot, secondRoot], null);
  fixture.body.scrollHeight = 2400;
  fixture.body.clientHeight = 600;
  fixture.body.scrollTop = 0;
  fixture.body.scrollTo = ({ top }) => { fixture.body.scrollTop = top; };
  firstRoot.scrollHeight = firstRoot.clientHeight = 600;
  secondRoot.scrollHeight = secondRoot.clientHeight = 600;
  fixture.document.scrollingElement = fixture.body;
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const discovery = discoverActiveConversationSurface();
    const result = await SCRAPER.extract();

    assert.equal(discovery.ambiguous, true);
    assert.equal(discovery.groups.length, 2);
    assert.equal(result.metadata.coverage.activeSurfaceAmbiguous, true);
    assert.equal(result.metadata.coverage.complete, false);
    assert.deepEqual(result.messages, []);
    assert.equal(JSON.stringify(result.messages).includes('BODY ROOT ONE STALE TEXT'), false);
    assert.equal(JSON.stringify(result.messages).includes('BODY ROOT TWO OTHER TEXT'), false);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('rejects a connected old surface when the current document surface switches', async () => {
  const oldTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'CONNECTED OLD SURFACE TEXT')]);
  const newTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-2',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'CONNECTED NEW SURFACE TEXT')]);
  const oldSurface = new FixtureNode('div', {}, '', [oldTurn]);
  const newSurface = new FixtureNode('div', {}, '', [newTurn]);
  const fixture = makeSurfaceFixture([oldSurface, newSurface], oldSurface);
  oldSurface.scrollTop = 500;
  newSurface.scrollTop = 0;
  let switched = false;
  oldSurface.scrollTo = ({ top }) => {
    oldSurface.scrollTop = top;
    if (switched) return;
    switched = true;
    fixture.document.scrollingElement = newSurface;
  };
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(oldSurface);
    const result = await collectVirtualizedTurns(adapter, fastLimits());

    assert.equal(result.records.length, 0);
    assert.equal(result.coverage.currentSurfaceChanged, true, JSON.stringify(result.coverage));
    assert.equal(result.coverage.scrollContainerReplaced, true);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.restoration.restored, false);
    assert.equal(JSON.stringify(result.records).includes('CONNECTED OLD SURFACE TEXT'), false);
    assert.ok(result.warnings.some(warning => warning.includes('surface changed')));
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('keeps an invalid zero boundary pass request partial after a no-op scroll', async () => {
  const adapter = makeBoundaryAdapter(() => ({
    records: [record('zero-boundary', 1, 'bounded evidence')],
    truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    boundaryStablePasses: 0,
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0
  }));

  assert.equal(result.coverage.effectiveLimits.boundaryStablePasses, 1);
  assert.equal(result.coverage.topReached, false);
  assert.equal(result.coverage.bottomReached, false);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.warnings.some(warning => warning.includes('boundaryStablePasses')));
});

test('keeps ambiguous and normal collection coverage schemas in parity', async () => {
  const normal = await collectVirtualizedTurns(
    makeBoundaryAdapter(() => ({ records: [record('schema', 1, 'schema evidence')], truncated: false })),
    fastLimits({ hydrationStablePasses: 0, hydrationMinSettleMs: 0, maxHydrationRetries: 0 })
  );
  const firstTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'SCHEMA FIRST')]);
  const secondTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-2',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'SCHEMA SECOND')]);
  const fixture = makeSurfaceFixture([
    new FixtureNode('div', { 'data-active': 'true' }, '', [firstTurn]),
    new FixtureNode('div', { 'data-active': 'true' }, '', [secondTurn])
  ]);
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const ambiguous = await SCRAPER.extract();
    assert.deepEqual(
      Object.keys(ambiguous.metadata.coverage).sort(),
      Object.keys(normal.coverage).sort()
    );
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('bounds oversized portal identity tokenization without exposing the attribute', () => {
  const hugeIdentity = 'portal-token '.repeat(20000);
  const panel = new FixtureNode('div', {
    id: 'bounded-thinking-panel',
    'data-testid': 'screen-threadFlyOut',
    'data-message-id': hugeIdentity,
    'data-state': 'open'
  }, '', [new FixtureNode('div', { slot: 'content' },
    'This portal must remain untrusted when its identity attribute is oversized.')]);
  const control = new FixtureNode('button', {
    id: 'bounded-thought-control',
    'aria-controls': 'bounded-thinking-panel',
    'aria-expanded': 'true'
  }, 'Thought for 9 seconds');
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-message-id': 'current-message',
    'data-turn': 'assistant'
  }, '', [control]);
  const body = new FixtureNode('body', {}, '', [panel, turn]);
  const previousDocument = global.document;
  global.document = { body, documentElement: body, scrollingElement: body };
  try {
    const snapshot = SCRAPER.snapshotTurn(turn, 0);

    assert.equal(snapshot.thinking, null);
    assert.equal(snapshot.hydrationPending, true);
    assert.equal(snapshot.domTokenLimitReached, true);
    assert.equal(snapshot.domScanTruncated, false);
    assert.equal(JSON.stringify(snapshot).includes(hugeIdentity), false);
  } finally {
    global.document = previousDocument;
  }
});

test('reports a near-deadline current-surface rediscovery as bounded partial coverage', async () => {
  const oldTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'NEAR DEADLINE OLD TEXT')]);
  const newTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-2',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'NEAR DEADLINE NEW TEXT')]);
  const oldSurface = new FixtureNode('div', {}, '', [oldTurn]);
  const newSurface = new FixtureNode('div', {}, '', [newTurn]);
  const fixture = makeSurfaceFixture([oldSurface, newSurface], newSurface);
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(oldSurface);
    let clockReads = 0;
    adapter.now = () => (clockReads++ < 5 ? 0 : 10);
    const result = await collectVirtualizedTurns(adapter, {
      maxDurationMs: 5,
      maxIterations: 3,
      settleMs: 1,
      hydrationPollMs: 1,
      hydrationMinSettleMs: 0,
      hydrationStablePasses: 0,
      maxHydrationRetries: 0
    });

    assert.equal(result.coverage.domDeadlineReached, true);
    assert.equal(result.coverage.timeBoundExceeded, true);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.partial, true);
    assert.ok(result.coverage.domScannedNodes <= result.coverage.maxDomScanNodes);
    assert.equal(JSON.stringify(result.records).includes('NEAR DEADLINE OLD TEXT'), false);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('public extraction keeps late model text truncation from becoming a false node/depth cap', async () => {
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'FULL SYNTHETIC CHAT BODY')]);
  const longModelLabel = new FixtureNode('button', { class: 'group' },
    'M'.repeat(COLLECTION_LIMITS.maxDomAttributeChars + 300));
  const surface = new FixtureNode('div', { 'data-active': 'true' }, '', [turn]);
  const fixture = makeSurfaceFixture([surface], surface);
  fixture.body.appendChild(longModelLabel);
  const previousDocument = global.document;
  const previousWindow = global.window;
  const originalAdapterFactory = SCRAPER.makeVirtualizationAdapter;
  let virtualNow = typeof performance !== 'undefined' ? performance.now() : Date.now();
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  SCRAPER.makeVirtualizationAdapter = () => {
    const adapter = makeBoundaryAdapter(() => ({
      records: [record('synthetic-extract', 1, 'FULL SYNTHETIC CHAT BODY')],
      truncated: false
    }));
    adapter.now = () => virtualNow;
    adapter.wait = async ms => { virtualNow += ms; };
    return adapter;
  };
  try {
    const result = await SCRAPER.extract();

    assert.deepEqual(result.messages.map(message => message.content), ['FULL SYNTHETIC CHAT BODY']);
    assert.equal(result.metadata.coverage.scanIncomplete, true);
    assert.equal(result.metadata.coverage.textLimitReached, true);
    assert.equal(result.metadata.coverage.domScanLimitReached, false);
    assert.equal(result.metadata.coverage.domDepthLimitReached, false);
    assert.equal(result.metadata.coverage.complete, false);
    assert.ok(result.metadata.warnings.some(warning => warning.includes('model metadata exceeded the bounded text limit')));
    assert.equal(result.metadata.warnings.some(warning => /node bound|depth bound/.test(warning)), false);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
    SCRAPER.makeVirtualizationAdapter = originalAdapterFactory;
  }
});

test('a discovery deadline does not misclassify a connected scroller as replaced', () => {
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'CONNECTED CONTENT')]);
  const surface = new FixtureNode('div', {}, '', [turn]);
  const fixture = makeSurfaceFixture([surface], surface);
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(surface);
    assert.throws(() => adapter.writeScrollTop(0, {
      shouldContinue: () => false,
      getRemainingMs: () => 0
    }), /discovery reached the deadline/);
    const status = adapter.getScrollContainerStatus();
    assert.equal(status.scopeTimedOut, true);
    assert.equal(status.activeConnected, true);
    assert.equal(status.replaced, false);
    assert.equal(status.currentSurfaceChanged, false);
    assert.equal(status.scopeAmbiguous, false);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('unique mounted ChatGPT wrappers validate the same scroller without repeated full discovery', () => {
  const turn = new FixtureNode('div', { 'data-turn-key': 'turn-a' }, '', [
    new FixtureNode('div', {}, 'CURRENT CONTENT')
  ]);
  const surface = new FixtureNode('div', { class: 'thread-scroll-container' }, '', [turn]);
  const fixture = makeSurfaceFixture([surface], surface);
  surface.classList = { contains: name => name === 'thread-scroll-container' };
  turn.closest = () => surface;
  fixture.document.location = { pathname: '/c/current', search: '' };
  let turnQueries = 0;
  fixture.document.querySelectorAll = selector => {
    if (selector === '[data-turn-key]') { turnQueries++; return [turn]; }
    return fixture.body.querySelectorAll(selector);
  };
  fixture.document.querySelector = () => null;
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(surface);
    assert.equal(adapter.readScrollState().maxTop, 500);
    assert.equal(turnQueries, 1);
    assert.equal(adapter.getScrollContainerStatus().replaced, false);

    fixture.document.location.pathname = '/c/other';
    assert.throws(() => adapter.readScrollState(), /changed routes/);
    assert.equal(adapter.getScrollContainerStatus().currentSurfaceChanged, true);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('bounds late model discovery with the extraction deadline', async () => {
  const previousDocument = global.document;
  const previousWindow = global.window;
  const previousPerformance = global.performance;
  let modelLookupStarted = false;
  const clockStart = previousPerformance.now();
  global.performance = {
    now: () => modelLookupStarted ? COLLECTION_LIMITS.maxDurationMs + 1
      : previousPerformance.now() - clockStart
  };
  class LateModelNode extends FixtureNode {
    getAttribute(name) {
      if (name === 'class') modelLookupStarted = true;
      return super.getAttribute(name);
    }
  }
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'LATE MODEL EVIDENCE')]);
  const modelButton = new LateModelNode('button', { class: 'group' }, 'GPT-5');
  const body = new FixtureNode('body', {}, '', [turn, modelButton]);
  body.scrollHeight = body.clientHeight = 600;
  body.scrollTop = 0;
  body.scrollTo = ({ top }) => { body.scrollTop = top; };
  const documentFixture = {
    body,
    documentElement: body,
    scrollingElement: body,
    title: 'Late model - ChatGPT'
  };
  global.document = documentFixture;
  global.window = { innerHeight: 800 };
  try {
    const result = await SCRAPER.extract();

    assert.equal(result.metadata.coverage.domDeadlineReached, true);
    assert.equal(result.metadata.coverage.timeBoundExceeded, true);
    assert.equal(result.metadata.coverage.complete, false);
    assert.ok(result.metadata.warnings.some(warning => warning.includes('model discovery') && warning.includes('deadline')));
    assert.equal(JSON.stringify(result.messages).includes('LATE MODEL EVIDENCE'), true);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
    global.performance = previousPerformance;
  }
});

test('fails closed when the active root switches inside the same scroll container', async () => {
  const oldTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'OLD SECRET')]);
  const newTurn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-2',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, 'CURRENT ROOT')]);
  const oldRoot = new FixtureNode('div', {}, '', [oldTurn]);
  const newRoot = new FixtureNode('div', { style: 'display: none' }, '', [newTurn]);
  const fixture = makeSurfaceFixture([oldRoot, newRoot]);
  fixture.document.scrollingElement = fixture.body;
  oldRoot.scrollHeight = oldRoot.clientHeight = 500;
  newRoot.scrollHeight = newRoot.clientHeight = 500;
  fixture.body.scrollTop = 0;
  fixture.body.scrollHeight = 1000;
  fixture.body.clientHeight = 500;
  fixture.body.scrollTo = ({ top }) => { fixture.body.scrollTop = top; };
  const previousDocument = global.document;
  const previousWindow = global.window;
  global.document = fixture.document;
  global.window = { innerHeight: 800 };
  try {
    const adapter = SCRAPER.makeVirtualizationAdapter(fixture.body);
    const originalSnapshot = adapter.snapshotWindowAsync.bind(adapter);
    let switched = false;
    adapter.snapshotWindowAsync = async (...args) => {
      const result = await originalSnapshot(...args);
      if (!switched) {
        switched = true;
        oldRoot.attributes.style = 'display: none';
        newRoot.attributes.style = '';
      }
      return result;
    };
    const result = await collectVirtualizedTurns(adapter, fastLimits({
      maxIterations: 2,
      hydrationStablePasses: 0,
      hydrationMinSettleMs: 0,
      maxHydrationRetries: 0
    }));

    assert.equal(result.records.length, 0);
    assert.equal(result.coverage.currentSurfaceChanged, true);
    assert.equal(result.coverage.rootChanged, true);
    assert.equal(result.coverage.scrollContainerReplaced, false);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.restoration.verified, false);
    assert.ok(result.warnings.some(warning => /root changed|surface changed/i.test(warning)));
    assert.equal(JSON.stringify(result.records).includes('OLD SECRET'), false);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
  }
});

test('skips hidden stale markdown before the visible content container', () => {
  const hidden = new FixtureNode('div', {
    class: 'markdown',
    style: 'display: none'
  }, 'OLD SECRET MARKDOWN');
  const visible = new FixtureNode('div', { class: 'markdown' }, 'VISIBLE CURRENT MARKDOWN');
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [hidden, visible]);

  const snapshot = SCRAPER.snapshotTurn(turn, 0);

  assert.equal(snapshot.content, 'VISIBLE CURRENT MARKDOWN');
  assert.equal(snapshot.content.includes('OLD SECRET MARKDOWN'), false);
});

test('cloned text excludes hidden descendants and a hidden parent', () => {
  const content = new FixtureNode('div', {}, '', [
    new FixtureNode('p', {}, 'VISIBLE BEFORE'),
    new FixtureNode('div', { style: 'display: none' }, '', [
      new FixtureNode('p', {}, 'HIDDEN SECRET')
    ]),
    new FixtureNode('p', {}, 'VISIBLE AFTER')
  ]);
  assert.match(SCRAPER.extractTextContent(content), /VISIBLE BEFORE/);
  assert.match(SCRAPER.extractTextContent(content), /VISIBLE AFTER/);
  assert.doesNotMatch(SCRAPER.extractTextContent(content), /HIDDEN SECRET/);

  new FixtureNode('div', { style: 'display: none' }, '', [content]);
  assert.equal(SCRAPER.extractTextContent(content), '');
});

test('preserves deadline evidence when discovery expires before root validation', async () => {
  const body = new FixtureNode('body');
  const documentFixture = {
    body,
    documentElement: body,
    scrollingElement: body,
    title: 'Deadline fixture - ChatGPT'
  };
  const direct = discoverActiveConversationSurface({
    document: documentFixture,
    limits: COLLECTION_LIMITS,
    deadlineAt: 0,
    now: () => 1
  });
  assert.equal(direct.scopeTimedOut, true);
  assert.equal(direct.domDeadlineReached, true);
  assert.equal(direct.scannedNodes, 0);

  const previousDocument = global.document;
  const previousWindow = global.window;
  const previousPerformance = global.performance;
  let performanceReads = 0;
  global.document = documentFixture;
  global.window = { innerHeight: 800 };
  global.performance = {
    now: () => performanceReads++ === 0 ? 0 : COLLECTION_LIMITS.maxDurationMs + 1
  };
  try {
    const result = await SCRAPER.extract();
    assert.equal(result.metadata.coverage.timeBoundExceeded, true);
    assert.equal(result.metadata.coverage.domDeadlineReached, true);
    assert.equal(result.metadata.coverage.partial, true);
    assert.equal(result.metadata.coverage.complete, false);
    assert.equal(result.metadata.warnings.some(warning => warning.includes('No conversation turns found')), false);
  } finally {
    global.document = previousDocument;
    global.window = previousWindow;
    global.performance = previousPerformance;
  }
});

test('honors a zero maxRecords ceiling without normalizing or sorting records', async () => {
  const state = { maxRecords: COLLECTION_LIMITS.maxRecords };
  const sorted = sortCollectedTurns([record('zero-sort', 1, 'should not survive')], state, {
    maxRecords: 0
  });
  assert.deepEqual(sorted, []);
  assert.equal(state.maxRecords, 0);
  assert.equal(state.recordLimitReached, true);

  const adapter = makeBoundaryAdapter(() => ({
    records: [record('zero-collector', 1, 'should not survive')],
    truncated: false
  }));
  const result = await collectVirtualizedTurns(adapter, fastLimits({
    maxRecords: 0,
    maxIterations: 1,
    hydrationStablePasses: 0,
    hydrationMinSettleMs: 0,
    maxHydrationRetries: 0
  }));
  assert.deepEqual(result.records, []);
  assert.equal(result.coverage.maxRecords, 0);
  assert.equal(result.coverage.recordLimitReached, true);
  assert.equal(result.coverage.partial, true);
});

test('bounds message text and oversized DOM state attributes without leaking raw input', () => {
  const textSuffix = 'OVER_LIMIT_MESSAGE_SECRET';
  const hugeContent = 'SAFE PREFIX ' + 'x'.repeat(COLLECTION_LIMITS.maxTextCharsPerRecord + 100) + textSuffix;
  const oversizedState = new FixtureNode('div', {
    class: 'markdown' + 'q'.repeat(COLLECTION_LIMITS.maxDomAttributeChars + 100)
  }, 'OVERSIZED STATE SECRET');
  const visibleMarkdown = new FixtureNode('div', { class: 'markdown' }, hugeContent);
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [oversizedState, visibleMarkdown]);

  const snapshot = SCRAPER.snapshotTurn(turn, 0);
  const serialized = JSON.stringify(snapshot);

  assert.ok(snapshot.content.length <= COLLECTION_LIMITS.maxTextCharsPerRecord);
  assert.equal(snapshot.content.includes(textSuffix), false);
  assert.equal(snapshot.content.includes('OVERSIZED STATE SECRET'), false);
  assert.equal(snapshot.textLimitReached, true);
  assert.equal(snapshot.domAttributeLimitReached, true);
  assert.equal(snapshot.domScanTruncated, false);
  assert.equal(serialized.includes('q'.repeat(COLLECTION_LIMITS.maxDomAttributeChars + 1)), false);
  assert.equal(serialized.includes(textSuffix), false);

  const direct = mergeOnce([record('text-limit', 1, hugeContent)]);
  const normalized = direct.collected.get('message:text-limit');
  assert.ok(normalized.content.length <= COLLECTION_LIMITS.maxTextCharsPerRecord);
  assert.equal(normalized.textLimitReached, true);
  assert.ok(Array.from(direct.warnings).some(warning => warning.includes('text retention limit')));
});

test('formatting preserves an 8493-character block below the record text limit', () => {
  const text = 'x'.repeat(8480) + 'END OF BLOCK!';
  assert.equal(text.length, 8493);
  for (const tag of ['pre', 'blockquote', 'strong', 'li']) {
    const part = new FixtureNode(tag, {}, text);
    const content = tag === 'li' ? new FixtureNode('ul', {}, '', [part]) : part;
    const turn = new FixtureNode('section', {
      'data-testid': 'conversation-turn-1', 'data-turn': 'assistant'
    }, '', [new FixtureNode('div', { class: 'markdown' }, '', [content])]);
    const snapshot = SCRAPER.snapshotTurn(turn, 0);
    assert.ok(snapshot.content.includes(text), `${tag} lost message text`);
    assert.equal(snapshot.textLimitReached, false, tag);
    assert.equal(snapshot.domScanTruncated, false, tag);
  }
});

test('text truncation alone does not report DOM node exhaustion', async () => {
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1', 'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' },
    'x'.repeat(COLLECTION_LIMITS.maxTextCharsPerRecord + 301))]);
  const snapshot = SCRAPER.snapshotTurn(turn, 0);
  const result = await collectVirtualizedTurns(makeBoundaryAdapter(() => ({
    records: [snapshot], truncated: false
  })), fastLimits());
  assert.equal(result.coverage.textLimitReached, true);
  assert.equal(result.coverage.domScanLimitReached, false);
  assert.equal(result.coverage.partial, true);
  assert.ok(result.warnings.every(warning => !/DOM enrichment|node bound/.test(warning)));
});

test('generic scope truncation keeps partial coverage without being mislabeled as a node cap', async () => {
  const cases = [
    {
      name: 'depth',
      flags: { scopeDepthCapped: true, scanStats: { truncated: true, depthCapped: true, scannedNodes: 8 } },
      node: false,
      depth: true,
      text: false
    },
    {
      name: 'text',
      flags: { scopeScanTruncated: true, scanStats: { truncated: true, textLimitReached: true,
        textTruncatedCount: 1, scannedNodes: 8 } },
      node: false,
      depth: false,
      text: true
    },
    {
      name: 'node',
      flags: { scopeNodeCapped: true, scanStats: { truncated: true, nodeCapped: true, scannedNodes: 8 } },
      node: true,
      depth: false,
      text: false
    }
  ];

  for (const scenario of cases) {
    const adapter = makeBoundaryAdapter(() => ({
      records: [record(`scope-${scenario.name}`, 1, 'visible captured markdown', {
        domScanTruncated: scenario.node || scenario.depth,
        domScanNodeCapped: scenario.node,
        domScanDepthCapped: scenario.depth
      })],
      truncated: false,
      ...scenario.flags
    }));
    const result = await collectVirtualizedTurns(adapter, fastLimits({
      maxIterations: 2,
      maxDurationMs: 1000,
      maxProgressIdleMs: 1000,
      settleMs: 0,
      hydrationPollMs: 0,
      hydrationMinSettleMs: 0,
      hydrationStablePasses: 0,
      maxHydrationRetries: 0,
      maxHydrationSettleMs: 0,
      boundaryStablePasses: 1,
      boundaryQuietMs: 0,
      oldestBoundaryQuietMs: 0
    }));

    assert.equal(result.coverage.scanIncomplete, true, scenario.name);
    assert.equal(result.coverage.domScanLimitReached, scenario.node, scenario.name);
    assert.equal(result.coverage.domDepthLimitReached, scenario.depth, scenario.name);
    assert.equal(result.coverage.textLimitReached, scenario.text, scenario.name);
    assert.equal(result.coverage.complete, false, scenario.name);
    assert.equal(result.warnings.some(warning => warning.includes('node bound')), scenario.node,
      `${scenario.name} node warning`);
    assert.equal(result.warnings.some(warning => warning.includes('depth bound')), scenario.depth,
      `${scenario.name} depth warning`);
    if (scenario.node || scenario.depth) {
      assert.equal(result.warnings.some(warning => warning.includes('Per-record ChatGPT DOM enrichment')), false,
        `${scenario.name} should use only the specific bound warning`);
    }
  }
});

test('DOM scan exhaustion is not mislabeled as image or text retention exhaustion', () => {
  const turn = new FixtureNode('section', {
    'data-testid': 'conversation-turn-1',
    'data-turn': 'assistant'
  }, '', [new FixtureNode('div', { class: 'markdown' }, '', [
    new FixtureNode('p', {}, 'short visible message')
  ])]);
  const snapshot = SCRAPER.snapshotTurn(turn, 0, {
    limits: Object.assign({}, COLLECTION_LIMITS, { maxDomScanNodes: 2 })
  });
  assert.equal(snapshot.domScanTruncated, true);
  assert.equal(snapshot.imageLimitReached, false);
  assert.equal(snapshot.imageTruncatedCount, 0);
  assert.equal(snapshot.textLimitReached, false);
  assert.equal(snapshot.textTruncatedCount, 0);
});
