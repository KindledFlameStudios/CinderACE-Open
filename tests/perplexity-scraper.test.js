'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const pdfGenerator = require('../pdf-export.js');

class FixtureNode {
  constructor(tagName, attributes, text) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.nodeType = 1;
    this.attributes = Object.assign({}, attributes || {});
    this._text = text || '';
    this.children = [];
    this.parentElement = null;
    this.className = this.attributes.class || '';
    this.isConnected = true;
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  get textContent() {
    return this._text + this.children.map(child => child.textContent).join('');
  }

  set textContent(value) {
    this._text = String(value || '');
    this.children = [];
  }

  get innerText() { return this.textContent; }

  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  contains(target) { return target === this || this.children.some(child => child.contains(target)); }

  matches(selector) {
    if (selector === '[data-workflow-items]') return this.hasAttribute('data-workflow-items');
    if (selector === '[data-workflow-entry]') return this.hasAttribute('data-workflow-entry');
    if (selector === '[class]') return !!this.className;
    if (selector === '[class*="whitespace-pre-line"]') return this.className.includes('whitespace-pre-line');
    if (selector.includes('.prose.dark\\:prose-invert')) {
      return this.className.includes('prose') && this.className.includes('dark:prose-invert');
    }
    if (selector.includes('[class*="prose"][class*="prose-invert"]')) {
      return this.className.includes('prose') && this.className.includes('prose-invert');
    }
    if (selector === 'a[href]') return this.tagName === 'A' && this.hasAttribute('href');
    if (selector === 'button' || selector === 'svg' || selector === 'pre' || selector === 'br' ||
        selector.includes('[role="button"]') || selector.includes('[class*="icon"]')) {
      return false;
    }
    const tagSelectors = selector.split(',').map(value => value.trim());
    if (tagSelectors.every(value => /^[a-z][a-z0-9-]*$/i.test(value))) {
      return tagSelectors.some(value => value.toUpperCase() === this.tagName);
    }
    return selector.toLowerCase() === this.tagName.toLowerCase();
  }

  querySelectorAll(selector) {
    const found = [];
    const visit = node => {
      for (const child of node.children || []) {
        if (child.matches?.(selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }

  cloneNode(deep) {
    const clone = new FixtureNode(this.tagName, this.attributes, this._text);
    if (deep) for (const child of this.children) clone.appendChild(child.cloneNode(true));
    return clone;
  }

  replaceWith(replacement) {
    const siblings = this.parentElement?.children;
    if (!siblings) return;
    const index = siblings.indexOf(this);
    if (index < 0) return;
    replacement.parentElement = this.parentElement;
    siblings[index] = replacement;
    this.parentElement = null;
  }

  insertAdjacentText(position, text) {
    const node = new FixtureTextNode(text);
    if (position === 'afterbegin') this._text = String(text) + this._text;
    else if (position === 'beforeend') this.appendChild(node);
    else if (position === 'beforebegin' || position === 'afterend') {
      const siblings = this.parentElement?.children;
      if (!siblings) return;
      const index = siblings.indexOf(this);
      siblings.splice(index + (position === 'afterend' ? 1 : 0), 0, node);
      node.parentElement = this.parentElement;
    }
  }
}

class FixtureTextNode {
  constructor(text) { this.nodeType = 3; this._text = String(text); this.parentElement = null; }
  get nodeValue() { return this._text; }
  get textContent() { return this._text; }
  matches() { return false; }
  querySelectorAll() { return []; }
  cloneNode() { return new FixtureTextNode(this._text); }
}

function buildMessageRow(role, text) {
  const row = new FixtureNode('div', { class: 'w-full' });
  const contentColumn = row.appendChild(new FixtureNode('div', { class: 'w-full flex flex-col' }));
  const entry = contentColumn.appendChild(new FixtureNode('div', {
    class: 'group/partition flex flex-col', 'data-workflow-entry': ''
  }));
  if (role === 'user') {
    entry.appendChild(new FixtureNode('div', {
      class: 'font-sans text-secondary text-xs text-center'
    }, 'timestamp header'));
  }
  const body = entry.appendChild(new FixtureNode('div', { 'data-workflow-items': '' }));
  if (role === 'assistant') {
    body.appendChild(new FixtureNode('div', { class: 'prose dark:prose-invert' }, text));
  } else {
    body.appendChild(new FixtureNode('div', {}, text));
  }
  return row;
}

function makeInlineStyle(initial = {}) {
  const declarations = new Map(Object.entries(initial).map(([name, declaration]) => [name, { ...declaration }]));
  return {
    declarations,
    getPropertyValue(name) { return declarations.get(name)?.value || ''; },
    getPropertyPriority(name) { return declarations.get(name)?.priority || ''; },
    setProperty(name, value, priority = '') { declarations.set(name, { value: String(value), priority: String(priority) }); },
    removeProperty(name) { declarations.delete(name); }
  };
}

function makeFixture(options) {
  const root = new FixtureNode('div', { class: 'flex flex-col gap-2' });
  const rows = Array.from({ length: 16 }, () => root.appendChild(new FixtureNode('div', { class: 'w-full' })));
  const scroller = new FixtureNode('div', { class: 'scrollable-container' });
  scroller.scrollTop = 1300;
  scroller.clientHeight = 300;
  scroller.scrollHeight = 1600;
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: scroller.clientHeight });
  scroller.appendChild(root);

  const records = [
    ['user', 'question 1'], ['assistant', 'answer 1'],
    ['user', 'question 2'], ['assistant', 'answer 2'],
    ['user', 'question 3'], ['assistant', 'answer 3'],
    ['user', 'question 4'], ['assistant', 'answer 4'],
    ['user', 'question 5'], ['assistant', 'answer 5'],
    ['user', 'question 6'], ['assistant', 'answer 6'],
    ['user', 'question 7'], ['assistant', 'answer 7 partial'],
    ['user', 'question 8'], ['assistant', 'answer 1']
  ];
  const visibleTicks = Array(16).fill(0);
  let sawInteriorHydration = false;
  const setRowContent = (index, content) => {
    const hydratedRow = buildMessageRow(records[index][0], content);
    const stableRow = rows[index];
    stableRow.children = [];
    for (const child of hydratedRow.children) stableRow.appendChild(child);
  };
  rows.forEach((row, index) => {
    row.getBoundingClientRect = () => {
      const top = index * 100 - scroller.scrollTop;
      return { top, bottom: top + 100 };
    };
  });
  if (!options?.onlyNewest) {
    setRowContent(13, 'answer 7 partial');
    setRowContent(14, 'question 8');
  }
  setRowContent(15, 'answer 1');

  const main = new FixtureNode('main');
  main.appendChild(scroller);
  const document = {
    scrollingElement: scroller,
    documentElement: main,
    body: main,
    querySelector(selector) {
      if (selector === 'main') return main;
      if (selector === '.max-w-threadContentWidth') return null;
      if (selector === '[class*="scrollable-container"]') return scroller;
      return null;
    },
    querySelectorAll(selector) { return main.querySelectorAll(selector); }
  };

  const updateVisibleRows = () => {
    const first = Math.max(0, Math.floor(scroller.scrollTop / 100));
    const last = Math.min(15, Math.ceil((scroller.scrollTop + scroller.clientHeight) / 100) - 1);
    rows.forEach((row, index) => {
      if (index < first || index > last) {
        row.children = [];
        return;
      }
      visibleTicks[index]++;
      const threshold = index === 10 ? 2 : (index === 11 || index === 12 ? 4 : 3);
      if (index >= 11 && index <= 12 && visibleTicks[index] === threshold &&
          root.children[10].textContent.trim() && root.children[13].textContent.trim() &&
          !root.children[11].textContent.trim() && !root.children[12].textContent.trim()) {
        sawInteriorHydration = true;
      }
      if (index <= 12 && visibleTicks[index] >= threshold) setRowContent(index, records[index][1]);
      if (index === 13 && visibleTicks[index] >= 3) setRowContent(index, 'answer 7 complete');
      if (index === 14 && visibleTicks[index] >= 3) setRowContent(index, records[index][1]);
    });
  };
  const hydrateAll = () => {
    records.forEach(([, text], index) => setRowContent(index, index === 13 ? 'answer 7 complete' : text));
  };

  return { document, root, rows, scroller, updateVisibleRows, hydrateAll, sawInteriorHydration: () => sawInteriorHydration };
}

const priorGlobals = {
  location: global.location,
  window: global.window,
  document: global.document,
  chrome: global.chrome
};
global.location = { href: 'https://www.perplexity.ai/search/test-route', origin: 'https://www.perplexity.ai' };
const mainWorldListeners = new Map();
global.window = {
  top: null, location: global.location,
  addEventListener(type, listener) {
    if (!mainWorldListeners.has(type)) mainWorldListeners.set(type, new Set());
    mainWorldListeners.get(type).add(listener);
  },
  removeEventListener(type, listener) { mainWorldListeners.get(type)?.delete(listener); }
};
global.window.top = global.window;
const guardMessages = [];
global.chrome = { runtime: {
  onMessage: { addListener() {} },
  async sendMessage(message) {
    guardMessages.push(message.action);
    if (message.action === 'arm' || message.action === 'check') {
      return { success: true, status: 'armed', suppressedWrites: 0 };
    }
    return { success: true, status: 'released', suppressedWrites: 0 };
  }
} };
const { PerplexityScraper, perplexityMessageListener } = require('../perplexity-scraper.js');
const productionGuardLimits = PerplexityScraper.scrollGuardLimits;
PerplexityScraper.scrollGuardLimits = { ...productionGuardLimits, requestTimeoutMs: 10 };

test('semantic content serialization preserves headings, list markers, and table cell boundaries', () => {
  const article = new FixtureNode('div');
  article.appendChild(new FixtureNode('h4', {}, 'Fixture heading'));

  const unordered = article.appendChild(new FixtureNode('ul'));
  unordered.appendChild(new FixtureNode('li', {}, 'First item'));
  unordered.appendChild(new FixtureNode('li', {}, 'Second item'));

  const ordered = article.appendChild(new FixtureNode('ol', { start: '3' }));
  ordered.appendChild(new FixtureNode('li', {}, 'Step three'));
  const explicitOrdinal = ordered.appendChild(new FixtureNode('li', { value: '7' }, 'Step seven'));
  const nested = explicitOrdinal.appendChild(new FixtureNode('ul'));
  nested.appendChild(new FixtureNode('li', {}, 'Nested item'));
  ordered.appendChild(new FixtureNode('li', {}, 'Step eight'));

  const table = article.appendChild(new FixtureNode('table'));
  const body = table.appendChild(new FixtureNode('tbody'));
  const headerRow = body.appendChild(new FixtureNode('tr'));
  headerRow.appendChild(new FixtureNode('th', {}, 'Column A'));
  headerRow.appendChild(new FixtureNode('th', {}, 'Column B'));
  const dataRow = body.appendChild(new FixtureNode('tr'));
  dataRow.appendChild(new FixtureNode('td', {}, 'Value A'));
  dataRow.appendChild(new FixtureNode('td', {}, 'Value|B'));

  assert.equal(article.querySelectorAll('h4').length, 1, 'fixture should expose heading nodes');
  assert.equal(article.querySelectorAll('tr').length, 2, 'fixture should expose table rows');
  const text = PerplexityScraper.extractTextContent(article);
  assert.match(text, /#### Fixture heading/);
  assert.match(text, /- First item\n/);
  assert.match(text, /- Second item\n/);
  assert.match(text, /3\. Step three\n/);
  assert.match(text, /7\. Step seven\n  - Nested item\n/);
  assert.match(text, /8\. Step eight\n/);
  assert.match(text, /\| Column A \| Column B \|\n\| --- \| --- \|\n\| Value A \| Value\\\|B \|/);
  assert.ok(text.indexOf('#### Fixture heading') < text.indexOf('- First item'));
  assert.ok(text.indexOf('8. Step eight') < text.indexOf('| Column A'));
});

test('serialized table cells round-trip literal escapes, real breaks, inline code, and links through PDF parsing', () => {
  const previousDocument = global.document;
  global.document = { createTextNode: text => new FixtureTextNode(text) };
  try {
    const article = new FixtureNode('article');
    const table = article.appendChild(new FixtureNode('table'));
    const row = table.appendChild(new FixtureNode('tr'));
    ['Escapes', 'Breaks', 'Literal', 'Link'].forEach(value => row.appendChild(new FixtureNode('th', {}, value)));
    const bodyRow = table.appendChild(new FixtureNode('tr'));
    const escaped = bodyRow.appendChild(new FixtureNode('td'));
    escaped.appendChild(new FixtureTextNode('regex \\| anchor and even \\\\| pair'));
    const breaks = bodyRow.appendChild(new FixtureNode('td'));
    breaks.appendChild(new FixtureTextNode('first line'));
    breaks.appendChild(new FixtureNode('br'));
    breaks.appendChild(new FixtureTextNode('second line'));
    const literal = bodyRow.appendChild(new FixtureNode('td'));
    literal.appendChild(new FixtureTextNode('literal <br> tag and `literal <br> tag`'));
    const link = bodyRow.appendChild(new FixtureNode('td'));
    link.appendChild(new FixtureNode('a', { href: 'https://fixture.test/source?x=1&y=2' }, 'Source & More'));

    const markdown = PerplexityScraper.extractTextContent(article);
    assert.match(markdown, /regex &#92;\\\| anchor and even &#92;&#92;\\\| pair/);
    assert.match(markdown, /first line<br>second line/);
    assert.match(markdown, /literal &lt;br&gt; tag and `literal &lt;br&gt; tag`/);
    assert.match(markdown, /\[Source &amp; More\]\(https:\/\/fixture\.test\/source\?x=1&amp;y=2\)/);

    const tableBlock = pdfGenerator.parseDetailedContent(markdown).blocks.find(block => block.type === 'table');
    assert.ok(tableBlock, 'production PDF parser should recognize scraper table output');
    const cells = tableBlock.rows[1].cells;
    assert.equal(cells[0].text, 'regex \\| anchor and even \\\\| pair');
    assert.equal(cells[1].text, 'first line\nsecond line');
    assert.equal(cells[2].text, 'literal <br> tag and literal <br> tag');
    assert.ok(cells[2].runs.some(run => run.type === 'code' && run.text === 'literal <br> tag'));
    assert.ok(cells[3].runs.some(run => run.type === 'link' && run.uri === 'https://fixture.test/source?x=1&y=2'));
  } finally {
    if (previousDocument === undefined) delete global.document;
    else global.document = previousDocument;
  }
});

test.after(() => {
  PerplexityScraper.scrollGuardLimits = productionGuardLimits;
  for (const [key, value] of Object.entries(priorGlobals)) {
    if (value === undefined) delete global[key];
    else global[key] = value;
  }
});

test('step deadline cleanup closes only capture-opened panels on the frozen route', async () => {
  const makeStepRow = initiallyOpen => {
    const row = new FixtureNode('div');
    const wrapper = row.appendChild(new FixtureNode('div'));
    const button = wrapper.appendChild(new FixtureNode('button', {}, '1 step completed'));
    let panel = null;
    let open = false;
    let clicks = 0;
    const setOpen = value => {
      open = value;
      if (value) {
        panel = wrapper.appendChild(new FixtureNode('div', { class: 'relative flex flex-col' },
          'Searching the web for useful information. Reviewing sources and checking the final answer.'));
      } else if (panel) {
        wrapper.children = wrapper.children.filter(child => child !== panel);
        panel.parentElement = null;
        panel = null;
      }
    };
    button.click = () => { clicks++; setOpen(!open); };
    row.querySelectorAll = selector => selector === 'button' ? [button] : [];
    if (initiallyOpen) setOpen(true);
    return { row, button, get open() { return open; }, get clicks() { return clicks; } };
  };

  const userOpened = makeStepRow(true);
  const userOpenedResult = await PerplexityScraper.findAndExpandSteps(
    userOpened.row, () => true, async () => true, async () => true, []
  );
  assert.equal(userOpenedResult.length, 1);
  assert.equal(userOpened.clicks, 0, 'capture must leave a user-opened panel open');
  assert.equal(userOpened.open, true);

  const deadline = makeStepRow(false);
  const openedPanels = [];
  let cleanupWaits = 0;
  const timedOutResult = await PerplexityScraper.findAndExpandSteps(
    deadline.row,
    () => true,
    async ms => ms !== 400,
    async ms => { cleanupWaits += ms; return true; },
    openedPanels
  );
  assert.deepEqual(timedOutResult, []);
  assert.equal(deadline.clicks, 2, 'an export-opened panel receives one close click after the productive wait refuses');
  assert.equal(deadline.open, false);
  assert.equal(cleanupWaits, 100, 'closure uses the separate reserved cleanup wait');
  assert.deepEqual(openedPanels, []);

  const navigated = makeStepRow(false);
  let routeCurrent = true;
  let forbiddenCleanupWaits = 0;
  const abandonedPanels = [];
  await PerplexityScraper.findAndExpandSteps(
    navigated.row,
    () => routeCurrent,
    async ms => { if (ms === 400) { routeCurrent = false; return false; } return true; },
    async () => { forbiddenCleanupWaits++; return true; },
    abandonedPanels
  );
  assert.equal(navigated.clicks, 1, 'navigation prevents clicking old route controls during cleanup');
  assert.equal(forbiddenCleanupWaits, 0);
  assert.equal(navigated.open, true, 'the old DOM is left to navigation teardown');
});

test('content-script listener captures hydrated workflow rows in order and reports complete boundaries', async () => {
  const fixture = makeFixture({ onlyNewest: true });
  global.document = fixture.document;
  global.window.location = global.location;

  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  let now = 0;
  PerplexityScraper.wait = async ms => { now += Math.max(ms, 10); fixture.updateVisibleRows(); };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;

  try {
    let response;
    const keepChannel = perplexityMessageListener(
      { command: 'EXTRACT_CONVERSATION' }, {}, value => { response = value; }
    );
    const shared = PerplexityScraper.extract();
    assert.equal(keepChannel, true);
    await shared;
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(response.success, true, response.error);
    assert.equal(response.data.messages.length, 16, JSON.stringify({
      got: response.data.messages.map(message => message.content),
      coverage: response.data.metadata.coverage, warnings: response.data.metadata.warnings
    }));
    assert.deepEqual(response.data.messages.map(message => message.content), [
      'question 1', 'answer 1', 'question 2', 'answer 2',
      'question 3', 'answer 3', 'question 4', 'answer 4',
      'question 5', 'answer 5', 'question 6', 'answer 6',
      'question 7', 'answer 7 complete', 'question 8', 'answer 1'
    ]);
    assert.ok(response.data.messages.filter(message => message.role === 'user')
      .every(message => !message.content.includes('timestamp')));
    assert.equal(response.data.metadata.coverage.complete, true, JSON.stringify({
      coverage: response.data.metadata.coverage, warnings: response.data.metadata.warnings
    }));
    assert.equal(response.data.metadata.coverage.partial, false);
    assert.deepEqual(response.data.metadata.warnings, []);
    assert.ok(response.data.metadata.coverage.scrollRestored);
    assert.equal(response.data.messages.filter(message => message.content === 'answer 1').length, 2,
      'identical answers in separate virtual windows remain separate rows');
    assert.ok(response.data.metadata.coverage.iterations > 1, 'walker should traverse more than one mounted window');
    assert.equal(fixture.sawInteriorHydration(), true,
      'the fixture should hydrate rows between already captured wrapper anchors');
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.activeCapture = null;
  }
});

test('capture keeps the verified half-step after a delayed follow-bottom reset', async () => {
  const fixture = makeFixture({ onlyNewest: true });
  fixture.scroller.scrollHeight = 1565;
  fixture.scroller.scrollTop = 1265;
  global.document = fixture.document;
  fixture.scroller.style = makeInlineStyle({ 'overflow-anchor': { value: 'auto', priority: 'important' } });
  let now = 0;
  let pendingFollowBottom = false;
  let unchangedRangeResetCount = 0;
  const upwardMoves = [];
  const events = [];
  fixture.scroller.scrollTo = ({ top, behavior }) => {
    assert.equal(behavior, 'instant');
    const before = fixture.scroller.scrollTop;
    fixture.scroller.scrollTop = top;
    if (top < before) {
      const requestedDelta = before - top;
      upwardMoves.push({ from: before, to: top, requestedDelta });
      // Model an app follow-bottom action deferred until after the first
      // hydration turn. It deliberately ignores overflow-anchor suppression.
      if (requestedDelta > 105) pendingFollowBottom = true;
    }
    events.push({ type: 'scroll', top });
  };

  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  PerplexityScraper.wait = async ms => {
    now += Math.max(ms, 10);
    fixture.updateVisibleRows();
    if (pendingFollowBottom) {
      const rangeBeforeReset = fixture.scroller.scrollHeight - fixture.scroller.clientHeight;
      fixture.scroller.scrollTop = rangeBeforeReset;
      assert.equal(fixture.scroller.scrollHeight - fixture.scroller.clientHeight, rangeBeforeReset,
        'the simulated follow-bottom reset does not change the scroll range');
      unchangedRangeResetCount++;
      pendingFollowBottom = false;
    }
    events.push({ type: 'wait', anchor: fixture.scroller.style.getPropertyValue('overflow-anchor') });
  };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;

  try {
    const capture = await PerplexityScraper.extract();
    const coverage = capture.metadata.coverage;
    const diagnostic = coverage.traversalDiagnostics;
    assert.equal(upwardMoves[0]?.requestedDelta, 210, 'the first regular .7 viewport move is accepted immediately');
    assert.equal(unchangedRangeResetCount, 1,
      'the first full stride returns to max during the later hydration turn at unchanged range');
    assert.equal(upwardMoves[1]?.requestedDelta, 105, 'the .35 recovery probe holds and becomes the effective stride');
    assert.ok(upwardMoves.slice(2).every(move => move.requestedDelta <= 105),
      'subsequent traversal never retries the larger stride that reset');
    assert.equal(capture.messages.length, 16, JSON.stringify({ messages: capture.messages.length, diagnostic }));
    assert.deepEqual(capture.messages.map(message => message.content), [
      'question 1', 'answer 1', 'question 2', 'answer 2',
      'question 3', 'answer 3', 'question 4', 'answer 4',
      'question 5', 'answer 5', 'question 6', 'answer 6',
      'question 7', 'answer 7 complete', 'question 8', 'answer 1'
    ]);
    assert.equal(coverage.complete, true, JSON.stringify(coverage));
    assert.equal(diagnostic.readerRevision, 'workflow-row-traversal-v5');
    assert.equal(diagnostic.anchoringSuppressed, true);
    assert.equal(diagnostic.scroll.effectiveStep, 105);
    assert.equal(diagnostic.scroll.strideReductions, 1);
    assert.equal(diagnostic.scroll.directionalReprobes, 1);
    assert.deepEqual(diagnostic.boundaryFlags, { newestStable: true, oldestStable: true });
    assert.ok(coverage.scrollRestored);
    assert.equal(fixture.scroller.style.getPropertyValue('overflow-anchor'), 'auto');
    assert.equal(fixture.scroller.style.getPropertyPriority('overflow-anchor'), 'important');
    const finalScroll = events.map(event => event.type).lastIndexOf('scroll');
    assert.equal(events[finalScroll + 1]?.anchor, 'auto',
      'the final viewport settle uses the original inline declaration');
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.activeCapture = null;
  }
});

test('capture disables native anchoring through delayed hydration and restores inline style exactly', async () => {
  const fixture = makeFixture({ onlyNewest: true });
  global.document = fixture.document;
  fixture.scroller.style = makeInlineStyle({ 'overflow-anchor': { value: 'auto', priority: 'important' } });
  let now = 0;
  let upwardWrites = 0;
  let immediateUpwardAcknowledged = false;
  let pendingAnchorReset = false;
  let delayedHydrationObserved = false;
  let delayedResetSuppressed = false;
  let resetRange = null;
  const events = [];
  fixture.scroller.scrollTo = ({ top, behavior }) => {
    assert.equal(behavior, 'instant');
    if (top < fixture.scroller.scrollTop) upwardWrites++;
    fixture.scroller.scrollTop = top;
    if (upwardWrites > 0 && fixture.scroller.scrollTop === top) immediateUpwardAcknowledged = true;
    events.push({ type: 'scroll', top });
  };

  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  PerplexityScraper.wait = async ms => {
    now += Math.max(ms, 10);
    if (pendingAnchorReset) {
      // A delayed row hydration would make Chromium's native anchor jump back
      // to the newest edge although the scroll range itself did not change.
      delayedHydrationObserved = true;
      resetRange = fixture.scroller.scrollHeight - fixture.scroller.clientHeight;
      if (fixture.scroller.style.getPropertyValue('overflow-anchor') === 'none') {
        delayedResetSuppressed = true;
      } else {
        fixture.scroller.scrollTop = resetRange;
      }
      pendingAnchorReset = false;
    }
    const before = fixture.root.children.filter(row => row.textContent.trim()).length;
    fixture.updateVisibleRows();
    const after = fixture.root.children.filter(row => row.textContent.trim()).length;
    if (upwardWrites > 0 && after > before) pendingAnchorReset = true;
    events.push({ type: 'wait', anchor: fixture.scroller.style.getPropertyValue('overflow-anchor') });
  };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;

  try {
    const capture = await PerplexityScraper.extract();
    const coverage = capture.metadata.coverage;
    const diagnostic = coverage.traversalDiagnostics;
    assert.equal(immediateUpwardAcknowledged, true, 'the scroller first honors an upward request immediately');
    assert.equal(delayedHydrationObserved, true, 'the fixture reaches the delayed hydration/reset boundary');
    assert.equal(delayedResetSuppressed, true, 'native anchoring stays disabled through the delayed hydration turn');
    assert.equal(resetRange, 1300, 'the simulated reset keeps the original scroll range unchanged');
    assert.equal(capture.messages.length, 16, JSON.stringify({ messages: capture.messages.length, diagnostic }));
    assert.deepEqual(capture.messages.map(message => message.content), [
      'question 1', 'answer 1', 'question 2', 'answer 2',
      'question 3', 'answer 3', 'question 4', 'answer 4',
      'question 5', 'answer 5', 'question 6', 'answer 6',
      'question 7', 'answer 7 complete', 'question 8', 'answer 1'
    ]);
    assert.equal(coverage.complete, true, JSON.stringify(coverage));
    assert.equal(diagnostic.stopReason, 'complete');
    assert.equal(diagnostic.anchoringSuppressed, true);
    assert.deepEqual(diagnostic.boundaryFlags, { newestStable: true, oldestStable: true });
    assert.ok(coverage.scrollRestored);
    const finalScroll = events.map(event => event.type).lastIndexOf('scroll');
    assert.equal(events[finalScroll + 1]?.anchor, 'auto',
      'the final viewport settle runs after the original anchor declaration is restored');
  } finally {
    assert.equal(fixture.scroller.style.getPropertyValue('overflow-anchor'), 'auto');
    assert.equal(fixture.scroller.style.getPropertyPriority('overflow-anchor'), 'important');
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.activeCapture = null;
  }
});

test('MAIN guard holds older-frontier mounts against bottom-follow writes independent of stride', async () => {
  const { cinderACEPerplexityMainScrollGuard } = require('../perplexity-scroll-guard.js');
  const fixture = makeFixture({ onlyNewest: true });
  const scroller = fixture.scroller;
  // Give the fixture the same prototype-owned geometry/setter shape as a DOM
  // element so the production MAIN-world guard can wrap and restore it.
  const nativeScrollerPrototype = Object.create(Object.getPrototypeOf(scroller));
  delete scroller.scrollTop;
  Object.defineProperties(nativeScrollerPrototype, {
    scrollTop: { configurable: true, enumerable: true,
      get() { return this._fixtureScrollTop || 0; },
      set(value) { this._fixtureScrollTop = Math.max(0, Math.min(Number(value) || 0, this.scrollHeight - this.clientHeight)); } },
    scrollHeight: { configurable: true, get() { return this._fixtureScrollHeight || 0; } },
    clientHeight: { configurable: true, get() { return this._fixtureClientHeight || 0; } }
  });
  Object.setPrototypeOf(scroller, nativeScrollerPrototype);
  scroller._fixtureScrollTop = 1300;
  scroller._fixtureScrollHeight = 1600;
  scroller._fixtureClientHeight = 300;
  scroller.classList = { contains: name => name === 'scrollable-container' };
  scroller.querySelector = selector => selector === '[data-workflow-entry], [data-workflow-items]' ? {} : null;
  fixture.document.querySelectorAll = ((existing) => selector => {
    if (selector.startsWith('[data-cinderace-scroll-guard=')) {
      const match = /^\[data-cinderace-scroll-guard="([^"]+)"\]$/.exec(selector);
      return match && scroller.getAttribute('data-cinderace-scroll-guard') === match[1] ? [scroller] : [];
    }
    return existing.call(fixture.document, selector);
  })(fixture.document.querySelectorAll);
  global.document = fixture.document;
  global.window.location = global.location;
  let guardArmed = false;
  const guardActions = [];
  const sequence = [];
  const oldSendMessage = global.chrome.runtime.sendMessage;
  const oldCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: require('node:crypto').webcrypto });
  global.chrome.runtime.sendMessage = async message => {
    guardMessages.push(message.action);
    guardActions.push(message.action);
    sequence.push(message.action);
    const result = cinderACEPerplexityMainScrollGuard(message.action, message.captureId,
      message.markerAttribute, message.frozenHref, message.expiresAt);
    if (message.action === 'arm') guardArmed = result.ok && result.status === 'armed';
    if (message.action === 'release') guardArmed = false;
    return { success: result.ok, status: result.status, suppressedWrites: result.suppressedWrites };
  };
  scroller.style = makeInlineStyle({ 'overflow-anchor': { value: 'auto', priority: 'important' } });
  let now = Date.now();
  let mountedOlderFrontier = false;
  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  fixture.scroller.scrollTo = ({ top, behavior }) => {
    assert.equal(behavior, 'instant');
    if (top < scroller.scrollTop) sequence.push('upward-write');
    scroller.scrollTop = top;
  };
  PerplexityScraper.wait = async ms => {
    now += Math.max(ms, 10);
    const priorCount = fixture.root.children.filter(row => row.textContent.trim()).length;
    fixture.updateVisibleRows();
    const nextCount = fixture.root.children.filter(row => row.textContent.trim()).length;
    if (!mountedOlderFrontier && nextCount > priorCount && scroller.scrollTop < scroller.scrollHeight - scroller.clientHeight) {
      mountedOlderFrontier = true;
      assert.equal(guardArmed, true, 'guard is armed before older workflow rows mount');
      const before = scroller.scrollTop;
      scroller.scrollTop = scroller.scrollHeight;
      assert.equal(scroller.scrollTop, before, 'actual MAIN setter suppresses the mount-triggered follow-bottom write');
    }
  };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;
  try {
    const capture = await PerplexityScraper.extract();
    const coverage = capture.metadata.coverage;
    const diagnostic = coverage.traversalDiagnostics;
    assert.equal(mountedOlderFrontier, true, JSON.stringify({ guardActions, diagnostic, rows: fixture.root.children.map(row => row.textContent.trim()) }));
    assert.equal(capture.messages.length, 16);
    assert.deepEqual(capture.messages.map(message => message.content), [
      'question 1', 'answer 1', 'question 2', 'answer 2',
      'question 3', 'answer 3', 'question 4', 'answer 4',
      'question 5', 'answer 5', 'question 6', 'answer 6',
      'question 7', 'answer 7 complete', 'question 8', 'answer 1'
    ]);
    assert.equal(coverage.complete, true, JSON.stringify(coverage));
    assert.equal(diagnostic.scrollGuard.armStatus, 'armed');
    assert.equal(diagnostic.scrollGuard.releaseStatus, 'released');
    assert.equal(diagnostic.scrollGuard.suppressedWrites, 1);
    assert.ok(guardActions.includes('check'), 'each upward write remains gated by a guard check');
    assert.ok(sequence.indexOf('check') < sequence.indexOf('upward-write'),
      'the MAIN guard check succeeds before the reader issues its first upward write');
    assert.equal(diagnostic.scroll.effectiveStep, null,
      'the bottom-follow suppression depends on older-row mounting, not a stride-reduction threshold');
    assert.ok(coverage.scrollRestored, 'the original viewport is restored after the guard releases');
    assert.equal(scroller.style.getPropertyValue('overflow-anchor'), 'auto');
    assert.equal(scroller.style.getPropertyPriority('overflow-anchor'), 'important');
    assert.equal(Object.getOwnPropertyDescriptor(scroller, 'scrollTop'), undefined,
      'release restores the original prototype setter');
    assert.equal(scroller.hasAttribute('data-cinderace-scroll-guard'), false);
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    global.chrome.runtime.sendMessage = oldSendMessage;
    if (oldCryptoDescriptor) Object.defineProperty(globalThis, 'crypto', oldCryptoDescriptor);
    else delete global.crypto;
    PerplexityScraper.activeCapture = null;
  }
});

test('reader fails closed when the scroll guard cannot arm', async () => {
  const fixture = makeFixture({ onlyNewest: true });
  global.document = fixture.document;
  let now = 0;
  let upwardWrites = 0;
  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  const oldRequest = PerplexityScraper.requestScrollResetGuard;
  const oldCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: require('node:crypto').webcrypto });
  fixture.scroller.style = makeInlineStyle({ 'overflow-anchor': { value: 'auto', priority: 'important' } });
  fixture.scroller.scrollTo = ({ top }) => {
    if (top < fixture.scroller.scrollTop) upwardWrites++;
    fixture.scroller.scrollTop = top;
  };
  PerplexityScraper.wait = async ms => { now += Math.max(ms, 10); fixture.updateVisibleRows(); };
  PerplexityScraper.requestScrollResetGuard = async action => ({
    success: action === 'release', status: action === 'arm' ? 'execution-unavailable' : 'released-before-arm', suppressedWrites: 0
  });
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;
  try {
    const capture = await PerplexityScraper.extract();
    const diagnostic = capture.metadata.coverage.traversalDiagnostics;
    assert.equal(capture.metadata.coverage.complete, false);
    assert.equal(diagnostic.stopReason, 'scroll-reset-guard-unavailable');
    assert.equal(diagnostic.scrollGuard.armStatus, 'execution-unavailable');
    assert.equal(upwardWrites, 0, 'upward traversal never starts without a verified MAIN guard');
    assert.equal(fixture.scroller.style.getPropertyValue('overflow-anchor'), 'auto');
    assert.equal(fixture.scroller.style.getPropertyPriority('overflow-anchor'), 'important');
    assert.equal(fixture.scroller.hasAttribute('data-cinderace-scroll-guard'), false,
      'the temporary target marker is cleared on the arm failure path');
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.requestScrollResetGuard = oldRequest;
    if (oldCryptoDescriptor) Object.defineProperty(globalThis, 'crypto', oldCryptoDescriptor);
    else delete global.crypto;
    PerplexityScraper.activeCapture = null;
  }
});

test('capture finally releases an armed MAIN guard before restoring style after a thrown read', async () => {
  const fixture = makeFixture({ onlyNewest: true });
  global.document = fixture.document;
  const events = [];
  const originalStyle = makeInlineStyle({ 'overflow-anchor': { value: 'auto', priority: 'important' } });
  fixture.scroller.style = {
    getPropertyValue: name => originalStyle.getPropertyValue(name),
    getPropertyPriority: name => originalStyle.getPropertyPriority(name),
    setProperty(name, value, priority) {
      events.push(value === 'none' ? 'suppress-style' : 'restore-style');
      originalStyle.setProperty(name, value, priority);
    },
    removeProperty(name) { events.push('restore-style'); originalStyle.removeProperty(name); }
  };
  let now = 0;
  let armed = false;
  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  const oldRequest = PerplexityScraper.requestScrollResetGuard;
  const oldSnapshot = PerplexityScraper.snapshotWorkflow;
  PerplexityScraper.wait = async ms => {
    now += Math.max(ms, 10);
    if (armed) throw new Error('fixture read failed after guard arm');
  };
  PerplexityScraper.requestScrollResetGuard = async (action, ...args) => {
    events.push(action);
    if (action === 'arm') armed = true;
    if (action === 'release') armed = false;
    return { success: true, status: action === 'release' ? 'released' : 'armed', suppressedWrites: 0 };
  };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;
  try {
    await assert.rejects(PerplexityScraper.extract(), /fixture read failed after guard arm/);
    const releaseIndex = events.indexOf('release');
    const restoreIndex = events.indexOf('restore-style');
    assert.ok(events.includes('arm'), JSON.stringify(events));
    assert.ok(releaseIndex > events.indexOf('arm'), JSON.stringify(events));
    assert.ok(restoreIndex > releaseIndex, JSON.stringify(events));
    assert.equal(armed, false, 'the outstanding page-world guard is released on the thrown path');
    assert.equal(originalStyle.getPropertyValue('overflow-anchor'), 'auto');
    assert.equal(originalStyle.getPropertyPriority('overflow-anchor'), 'important');
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.requestScrollResetGuard = oldRequest;
    PerplexityScraper.snapshotWorkflow = oldSnapshot;
    PerplexityScraper.activeCapture = null;
  }
});

test('a delayed successful probe reply cannot scroll after the workflow root is detached', async () => {
  const fixture = makeFixture({ onlyNewest: true });
  global.document = fixture.document;
  let now = 0;
  let checks = 0;
  let upwardWrites = 0;
  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  const oldRequest = PerplexityScraper.requestScrollResetGuard;
  fixture.scroller.scrollTo = ({ top }) => {
    if (top < fixture.scroller.scrollTop) upwardWrites++;
    fixture.scroller.scrollTop = top;
  };
  PerplexityScraper.wait = async ms => { now += Math.max(ms, 10); fixture.updateVisibleRows(); };
  PerplexityScraper.requestScrollResetGuard = async action => {
    if (action === 'check' && ++checks === 2) fixture.root.isConnected = false;
    return { success: true, status: action === 'release' ? 'released' : 'armed', suppressedWrites: 0 };
  };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;
  try {
    const capture = await PerplexityScraper.extract();
    const coverage = capture.metadata.coverage;
    assert.equal(checks, 2, 'the traversal reaches the shorter directional probe');
    assert.equal(upwardWrites, 1, 'the stale second check cannot issue the probe scroll');
    assert.equal(coverage.complete, false);
    assert.equal(coverage.traversalDiagnostics.stopReason, 'container-changed');
    assert.equal(coverage.scrollRestored, false, 'detached containers are not treated as restored');
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.requestScrollResetGuard = oldRequest;
    PerplexityScraper.activeCapture = null;
  }
});

test('post-check write gate rechecks route, trusted input, and productive deadline', async () => {
  for (const stale of ['route', 'input', 'deadline']) {
    const fixture = makeFixture({ onlyNewest: true });
    global.document = fixture.document;
    let now = 0;
    let checks = 0;
    let upwardWrites = 0;
    const frozenHref = global.location.href;
    const oldWait = PerplexityScraper.wait;
    const oldNow = PerplexityScraper.now;
    const oldLimits = PerplexityScraper.captureLimits;
    const oldRequest = PerplexityScraper.requestScrollResetGuard;
    const oldHref = global.location.href;
    fixture.scroller.scrollTo = ({ top }) => { if (top < fixture.scroller.scrollTop) upwardWrites++; };
    PerplexityScraper.wait = async ms => { now += Math.max(ms, 10); fixture.updateVisibleRows(); };
    PerplexityScraper.requestScrollResetGuard = async action => {
      if (action === 'check' && ++checks === 2) {
        if (stale === 'route') global.location.href = 'https://www.perplexity.ai/search/stale';
        if (stale === 'input') {
          for (const listener of [...(mainWorldListeners.get('wheel') || [])]) listener({ isTrusted: true });
        }
        if (stale === 'deadline') now = 6000;
      }
      return { success: true, status: action === 'release' ? 'released' : 'armed', suppressedWrites: 0 };
    };
    PerplexityScraper.now = () => now;
    PerplexityScraper.captureLimits = {
      maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
    };
    PerplexityScraper.activeCapture = null;
    try {
      const capture = await PerplexityScraper.extract();
      const coverage = capture.metadata.coverage;
      assert.equal(checks, 2, stale);
      assert.equal(upwardWrites, 1, `${stale}: only the first, already-authorized upward step may occur`);
      assert.equal(coverage.complete, false, stale);
      if (stale === 'route') assert.equal(coverage.routeChanged, true);
      if (stale === 'input') assert.match(capture.metadata.warnings.join(' '), /trusted user input/i);
      if (stale === 'deadline') assert.equal(coverage.timedOut, true);
    } finally {
      global.location.href = oldHref;
      assert.equal(global.location.href, frozenHref);
      PerplexityScraper.wait = oldWait;
      PerplexityScraper.now = oldNow;
      PerplexityScraper.captureLimits = oldLimits;
      PerplexityScraper.requestScrollResetGuard = oldRequest;
      PerplexityScraper.activeCapture = null;
    }
  }
});

test('guard terminal causes remain partial even when current route has returned', async () => {
  for (const terminal of ['route-changed', 'user-input', 'expired']) {
    const fixture = makeFixture({ onlyNewest: false });
    global.document = fixture.document;
    fixture.scroller.style = makeInlineStyle({ 'overflow-anchor': { value: 'auto', priority: 'important' } });
    let now = 0;
    let releaseHref = global.location.href;
    const oldWait = PerplexityScraper.wait;
    const oldNow = PerplexityScraper.now;
    const oldLimits = PerplexityScraper.captureLimits;
    const oldRequest = PerplexityScraper.requestScrollResetGuard;
    PerplexityScraper.wait = async ms => { now += Math.max(ms, 10); fixture.updateVisibleRows(); };
    PerplexityScraper.requestScrollResetGuard = async action => {
      if (action !== 'release') return { success: true, status: 'armed', suppressedWrites: 0 };
      if (terminal === 'route-changed') {
        releaseHref = global.location.href;
        global.location.href = 'https://www.perplexity.ai/search/away';
        global.location.href = releaseHref;
      }
      return { success: true, status: terminal, suppressedWrites: 0 };
    };
    PerplexityScraper.now = () => now;
    PerplexityScraper.captureLimits = {
      maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
    };
    PerplexityScraper.activeCapture = null;
    try {
      const capture = await PerplexityScraper.extract();
      const coverage = capture.metadata.coverage;
      assert.equal(coverage.complete, false, terminal);
      assert.equal(coverage.scrollRestored, false, terminal);
      if (terminal === 'route-changed') {
        assert.equal(coverage.routeChanged, true);
        assert.equal(coverage.traversalDiagnostics.stopReason, 'route-changed');
      } else if (terminal === 'user-input') {
        assert.equal(coverage.traversalDiagnostics.stopReason, 'user-input');
        assert.match(capture.metadata.warnings.join(' '), /trusted user input/i);
      } else {
        assert.equal(coverage.timedOut, true);
        assert.equal(coverage.traversalDiagnostics.stopReason, 'scroll-guard-expired');
      }
    } finally {
      global.location.href = releaseHref;
      PerplexityScraper.wait = oldWait;
      PerplexityScraper.now = oldNow;
      PerplexityScraper.captureLimits = oldLimits;
      PerplexityScraper.requestScrollResetGuard = oldRequest;
      PerplexityScraper.activeCapture = null;
    }
  }
});

test('reader remembers away-and-back navigation during final restore settling', async () => {
  const fixture = makeFixture({ onlyNewest: false });
  global.document = fixture.document;
  const previousNavigation = global.window.navigation;
  const navigationListeners = new Map();
  global.window.navigation = {
    addEventListener(type, listener) {
      if (!navigationListeners.has(type)) navigationListeners.set(type, new Set());
      navigationListeners.get(type).add(listener);
    },
    removeEventListener(type, listener) { navigationListeners.get(type)?.delete(listener); }
  };
  let now = 0;
  let released = false;
  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  const oldRequest = PerplexityScraper.requestScrollResetGuard;
  PerplexityScraper.wait = async ms => {
    now += Math.max(ms, 10);
    fixture.updateVisibleRows();
    if (released) {
      global.location.href = 'https://www.perplexity.ai/search/away';
      for (const listener of [...(navigationListeners.get('navigate') || [])]) {
        listener({ type: 'navigate', destination: { url: global.location.href } });
      }
      global.location.href = 'https://www.perplexity.ai/search/test-route';
      released = false;
    }
  };
  PerplexityScraper.requestScrollResetGuard = async action => {
    if (action === 'release') released = true;
    return { success: true, status: action === 'release' ? 'released' : 'armed', suppressedWrites: 0 };
  };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;
  try {
    const capture = await PerplexityScraper.extract();
    assert.equal(global.location.href, 'https://www.perplexity.ai/search/test-route');
    assert.equal(capture.metadata.coverage.routeChanged, true);
    assert.equal(capture.metadata.coverage.complete, false);
    assert.equal(capture.metadata.coverage.scrollRestored, false);
    assert.equal(capture.metadata.coverage.traversalDiagnostics.stopReason, 'route-changed');
  } finally {
    global.window.navigation = previousNavigation;
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.requestScrollResetGuard = oldRequest;
    PerplexityScraper.activeCapture = null;
  }
});

test('same-URL Navigation API state updates do not invalidate the Perplexity route', async () => {
  const fixture = makeFixture({ onlyNewest: false });
  global.document = fixture.document;
  const previousNavigation = global.window.navigation;
  const navigationListeners = new Map();
  global.window.navigation = {
    addEventListener(type, listener) {
      if (!navigationListeners.has(type)) navigationListeners.set(type, new Set());
      navigationListeners.get(type).add(listener);
    },
    removeEventListener(type, listener) { navigationListeners.get(type)?.delete(listener); }
  };
  let now = 0;
  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  PerplexityScraper.wait = async ms => {
    now += Math.max(ms, 10);
    fixture.updateVisibleRows();
    for (const listener of [...(navigationListeners.get('navigate') || [])]) {
      listener({ type: 'navigate', destination: { url: global.location.href } });
    }
  };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;
  try {
    const capture = await PerplexityScraper.extract();
    assert.equal(capture.metadata.coverage.complete, true);
    assert.equal(capture.metadata.coverage.routeChanged, false);
  } finally {
    global.window.navigation = previousNavigation;
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.activeCapture = null;
  }
});

test('finally restores an originally absent anchor declaration after capture throws', async () => {
  const fixture = makeFixture({ onlyNewest: true });
  global.document = fixture.document;
  fixture.scroller.style = makeInlineStyle();
  let now = 0;
  let observedSuppression = false;
  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  const oldSnapshot = PerplexityScraper.snapshotWorkflow;
  PerplexityScraper.wait = async ms => {
    now += Math.max(ms, 10);
    observedSuppression = fixture.scroller.style.getPropertyValue('overflow-anchor') === 'none' &&
      fixture.scroller.style.getPropertyPriority('overflow-anchor') === 'important';
  };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.snapshotWorkflow = () => { throw new Error('fixture snapshot failure'); };
  PerplexityScraper.activeCapture = null;

  try {
    await assert.rejects(PerplexityScraper.extract(), /fixture snapshot failure/);
    assert.equal(observedSuppression, true, 'anchoring is disabled before the core traversal throws');
    assert.equal(fixture.scroller.style.getPropertyValue('overflow-anchor'), '');
    assert.equal(fixture.scroller.style.getPropertyPriority('overflow-anchor'), '');
    assert.equal(fixture.scroller.style.declarations.has('overflow-anchor'), false,
      'finally preserves the original absence of an inline declaration');
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.snapshotWorkflow = oldSnapshot;
    PerplexityScraper.activeCapture = null;
  }
});

test('research-induced anchoring is sampled after one guarded enrichment per row', async () => {
  const fixture = makeFixture();
  fixture.hydrateAll();
  global.document = fixture.document;
  let now = 0;
  let researchAttempts = 0;
  const scrollBehaviors = [];
  fixture.scroller.scrollTo = ({ top, behavior }) => {
    scrollBehaviors.push(behavior);
    fixture.scroller.scrollTop = top;
  };

  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  const oldExpandResearch = PerplexityScraper.expandRowResearch;
  PerplexityScraper.wait = async ms => { now += Math.max(ms, 1); };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.expandRowResearch = async (row, messages, sourceIsCurrent, waitFor) => {
    researchAttempts++;
    if (!sourceIsCurrent() || await waitFor(20, 100) === false) return false;
    // Model Perplexity expanding/collapsing research content above the visible
    // anchor: the browser adjusts scrollTop and scrollHeight together.
    fixture.scroller.scrollHeight += 40;
    fixture.scroller.scrollTop += 40;
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      message.research = '[Perplexity Search Agent: 1 step completed]';
      message.model = 'Fixture model';
    }
    return true;
  };
  PerplexityScraper.activeCapture = null;

  try {
    const capture = await PerplexityScraper.extract();
    assert.equal(capture.metadata.coverage.complete, true, JSON.stringify(capture.metadata.coverage));
    assert.deepEqual(capture.messages.map(message => message.content), [
      'question 1', 'answer 1', 'question 2', 'answer 2',
      'question 3', 'answer 3', 'question 4', 'answer 4',
      'question 5', 'answer 5', 'question 6', 'answer 6',
      'question 7', 'answer 7 complete', 'question 8', 'answer 1'
    ]);
    assert.equal(researchAttempts, 8, 'each assistant row receives one research attempt');
    assert.ok(capture.messages.filter(message => message.role === 'assistant')
      .every(message => message.model === 'Fixture model' && message.research));
    assert.ok(scrollBehaviors.length > 0 && scrollBehaviors.every(value => value === 'instant'));
    const diagnostic = capture.metadata.coverage.traversalDiagnostics;
    assert.equal(diagnostic.readerRevision, 'workflow-row-traversal-v5');
    assert.equal(diagnostic.stopReason, 'complete');
    assert.equal(diagnostic.scrollGuard.armStatus, 'armed');
    assert.equal(diagnostic.scrollGuard.releaseStatus, 'released');
    assert.equal(diagnostic.scrollGuard.suppressedWrites, 0);
    assert.equal(diagnostic.retainedQuestionCount, 8);
    assert.equal(diagnostic.retainedAnswerCount, 8);
    assert.deepEqual(diagnostic.boundaryFlags, { newestStable: true, oldestStable: true });
    assert.ok(diagnostic.scroll.moveTail.length <= 4);
    assert.ok(diagnostic.scroll.requestedTop >= 0 && diagnostic.scroll.observedTop >= 0);
    assert.equal(JSON.stringify(diagnostic).includes('answer 1'), false,
      'traversal diagnostics contain no message text');
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.expandRowResearch = oldExpandResearch;
    PerplexityScraper.activeCapture = null;
  }
});

test('persistent scroll anchoring gets one directional re-probe then stops partial', async () => {
  const fixture = makeFixture({ onlyNewest: true });
  global.document = fixture.document;
  fixture.scroller.style = makeInlineStyle({ 'overflow-anchor': { value: 'auto', priority: '' } });
  let now = 0;
  let scrollCalls = 0;
  fixture.scroller.scrollTo = ({ top, behavior }) => {
    assert.equal(behavior, 'instant');
    scrollCalls++;
    // Simulate browser anchoring pinning the viewport near the newest edge
    // after each requested upward movement.
    fixture.scroller.scrollTop = Math.min(top + 240, fixture.scroller.scrollHeight - fixture.scroller.clientHeight);
  };

  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  PerplexityScraper.wait = async ms => { now += Math.max(ms, 1); };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 30, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;

  try {
    const capture = await PerplexityScraper.extract();
    const coverage = capture.metadata.coverage;
    const diagnostic = coverage.traversalDiagnostics;
    assert.ok(capture.messages.length > 0, 'partial traversal keeps messages already read');
    assert.equal(coverage.complete, false);
    assert.equal(diagnostic.stopReason, 'scroll-stalled');
    assert.equal(diagnostic.scroll.directionalReprobes, 1);
    assert.equal(diagnostic.scroll.noProgressSteps, 1);
    assert.equal(diagnostic.scroll.maxConsecutiveNoProgress, 1);
    assert.ok(scrollCalls <= 4, 'the stalled traversal cannot bounce indefinitely');
    assert.match(capture.metadata.warnings.join(' '), /made no progress/i);
    assert.equal(fixture.scroller.style.getPropertyValue('overflow-anchor'), 'auto',
      'the original declaration is restored on the stalled partial path');
    assert.equal(fixture.scroller.style.getPropertyPriority('overflow-anchor'), '');
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.activeCapture = null;
  }
});

test('capture-wide deadline bounds research waits and keeps the partial receipt', async () => {
  const fixture = makeFixture({ onlyNewest: true });
  global.document = fixture.document;
  fixture.scroller.style = makeInlineStyle({ 'overflow-anchor': { value: 'auto', priority: 'important' } });
  let now = 0;
  let researchWaits = 0;
  const events = [];
  fixture.scroller.scrollTo = ({ top }) => {
    events.push({ type: 'scroll', top });
    fixture.scroller.scrollTop = top;
  };

  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  const oldExpandResearch = PerplexityScraper.expandRowResearch;
  PerplexityScraper.wait = async ms => {
    now += ms;
    events.push({ type: 'wait', ms, anchor: fixture.scroller.style.getPropertyValue('overflow-anchor') });
    fixture.updateVisibleRows();
  };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 2400, settleMs: 160, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.expandRowResearch = async (row, messages, sourceIsCurrent, waitFor) => {
    researchWaits++;
    if (!sourceIsCurrent()) return false;
    const waited = await waitFor(400, 100);
    if (waited === false || !sourceIsCurrent()) return false;
    return true;
  };
  PerplexityScraper.activeCapture = null;

  try {
    const capture = await PerplexityScraper.extract();
    const coverage = capture.metadata.coverage;
    assert.ok(capture.messages.length > 0, 'messages captured before the deadline remain available');
    assert.equal(coverage.complete, false);
    assert.equal(coverage.traversalDiagnostics.stopReason, 'deadline');
    assert.ok(coverage.elapsedMs <= 2400, `elapsed ${coverage.elapsedMs}ms exceeded the shared deadline`);
    assert.equal(coverage.scrollRestored, true,
      'the reserved cleanup interval settles and verifies the original scroll position');
    const finalScrollWrite = events.map(event => event.type).lastIndexOf('scroll');
    assert.ok(finalScrollWrite >= 0 && events[finalScrollWrite + 1]?.type === 'wait' &&
      events[finalScrollWrite + 1].ms === 160 && events[finalScrollWrite + 1].anchor === 'auto',
    'restoration awaits the cleanup settle interval before read-back verification');
    assert.equal(fixture.scroller.style.getPropertyPriority('overflow-anchor'), 'important');
    assert.ok(researchWaits > 0, 'the deadline intersects the research enrichment path');
    assert.match(capture.metadata.warnings.join(' '), /reached its time limit/i);
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.expandRowResearch = oldExpandResearch;
    PerplexityScraper.activeCapture = null;
  }
});

test('short deadline uses its reserved interval to settle and verify scroll restoration', async () => {
  const fixture = makeFixture();
  fixture.hydrateAll();
  global.document = fixture.document;
  let now = 0;
  const events = [];
  fixture.scroller.scrollTo = ({ top }) => {
    events.push({ type: 'scroll', top });
    fixture.scroller.scrollTop = top;
  };

  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  PerplexityScraper.wait = async ms => { now += ms; events.push({ type: 'wait', ms }); };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 600, settleMs: 160, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;

  try {
    const capture = await PerplexityScraper.extract();
    const coverage = capture.metadata.coverage;
    assert.equal(coverage.traversalDiagnostics.stopReason, 'deadline');
    assert.equal(coverage.traversalDiagnostics.elapsedMs, 320,
      'capture stops productive work at 160ms and spends 160ms on bounded restoration verification');
    assert.equal(coverage.scrollRestored, true);
    assert.ok(capture.messages.length > 0, 'records captured before the stop remain available');
    const finalScrollWrite = events.map(event => event.type).lastIndexOf('scroll');
    assert.deepEqual(events[finalScrollWrite + 1], { type: 'wait', ms: 160 });
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.activeCapture = null;
  }
});

test('unknown non-prose workflow rows stay partial and preserve captured messages', async () => {
  const fixture = makeFixture();
  fixture.hydrateAll();
  const unknown = new FixtureNode('div', { class: 'w-full' });
  const entry = unknown.appendChild(new FixtureNode('div', { 'data-workflow-entry': '' }));
  entry.appendChild(new FixtureNode('div', { 'data-workflow-items': '' }, 'unclassified workflow payload'));
  fixture.root.children[5] = unknown;
  unknown.parentElement = fixture.root;
  global.document = fixture.document;

  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  let now = 0;
  PerplexityScraper.wait = async ms => { now += Math.max(ms, 10); };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;

  try {
    const messages = await PerplexityScraper.extract();
    assert.ok(messages.messages.length > 0);
    assert.equal(messages.metadata.coverage.complete, false);
    assert.match(messages.metadata.warnings.join(' '), /unresolved workflow rows/i);
  } finally {
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.activeCapture = null;
  }
});

test('single mounted final answer still discovers the bounded placeholder row list', () => {
  const fixture = makeFixture();
  for (const index of [13, 14]) fixture.rows[index].children = [];
  fixture.rows[15].children = [];
  fixture.rows[15].appendChild(buildMessageRow('assistant', 'latest answer').children[0]);
  global.document = fixture.document;
  const scope = PerplexityScraper.findWorkflowScope();
  assert.equal(scope.root, fixture.root);
  assert.equal(scope.nodes.length, 1);
  assert.equal(scope.root.children.length, 16);
});

test('legacy selector fallback retains research and model fields while marking history unknown', async () => {
  const user = { textContent: 'legacy query' };
  const prose = { className: 'prose dark:prose-invert', textContent: 'legacy answer' };
  const thread = { querySelectorAll(selector) {
    if (selector === '[class*="whitespace-pre-line"]') return [user];
    if (selector.includes('prose')) return [prose];
    return [];
  } };
  const oldQuery = global.document;
  global.document = { querySelector: () => thread };
  const oldFindSteps = PerplexityScraper.findAndExpandSteps;
  PerplexityScraper.findAndExpandSteps = async () => [{
    steps: 'search step details', label: '2 steps completed', model: 'Test model'
  }];
  try {
    const capture = await PerplexityScraper.extract();
    assert.deepEqual(capture.messages, [
      { role: 'user', content: 'legacy query' },
      {
        role: 'assistant', content: 'legacy answer',
        research: '[Perplexity Search Agent: 2 steps completed]\n\nsearch step details',
        model: 'Test model'
      }
    ]);
    assert.equal(capture.metadata.coverage.complete, false);
    assert.match(capture.metadata.warnings.join(' '), /history coverage is unknown/i);
  } finally {
    global.document = oldQuery;
    PerplexityScraper.findAndExpandSteps = oldFindSteps;
    PerplexityScraper.activeCapture = null;
  }
});

test('navigation while a same-source capture is queued does not read the new route', async () => {
  const fixture = makeFixture();
  global.document = fixture.document;
  const originalHref = global.location.href;
  let releaseWait;
  let documentReads = 0;
  const queryAll = fixture.document.querySelectorAll.bind(fixture.document);
  fixture.document.querySelectorAll = selector => { documentReads++; return queryAll(selector); };
  const oldWait = PerplexityScraper.wait;
  const oldLimits = PerplexityScraper.captureLimits;
  PerplexityScraper.wait = () => new Promise(resolve => { releaseWait = resolve; });
  PerplexityScraper.captureLimits = {
    maxIterations: 20, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.activeCapture = null;

  try {
    const first = PerplexityScraper.extract();
    for (let attempt = 0; attempt < 20 && !releaseWait; attempt++) await Promise.resolve();
    assert.equal(typeof releaseWait, 'function', 'first source should be awaiting its settle pass');
    const readsBeforeNavigation = documentReads;
    global.location.href = 'https://www.perplexity.ai/search/new-route';
    const queued = PerplexityScraper.extract();
    global.location.href = 'https://www.perplexity.ai/search/after-queued-request';
    releaseWait();
    await first;
    const next = await queued;
    assert.equal(next.metadata.url, 'https://www.perplexity.ai/search/new-route');
    assert.deepEqual(next.messages, []);
    assert.match(next.metadata.warnings.join(' '), /before Perplexity capture began/i);
    assert.equal(documentReads, readsBeforeNavigation, 'queued request must check its frozen route before DOM discovery');
  } finally {
    global.location.href = originalHref;
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.activeCapture = null;
  }
});

test('navigation during scroll restoration keeps captured records bound to their original URL', async () => {
  const fixture = makeFixture();
  global.document = fixture.document;
  fixture.scroller.style = makeInlineStyle({ 'overflow-anchor': { value: 'auto', priority: 'important' } });
  const originalHref = global.location.href;
  let now = 0;
  let bottomWrites = 0;
  let changeRouteOnNextWait = false;
  const oldWait = PerplexityScraper.wait;
  const oldNow = PerplexityScraper.now;
  const oldLimits = PerplexityScraper.captureLimits;
  const oldWrite = PerplexityScraper.writeScrollTop;
  PerplexityScraper.wait = async ms => {
    now += Math.max(ms, 10);
    fixture.updateVisibleRows();
    if (changeRouteOnNextWait) {
      global.location.href = 'https://www.perplexity.ai/search/after-navigation';
      changeRouteOnNextWait = false;
    }
  };
  PerplexityScraper.now = () => now;
  PerplexityScraper.captureLimits = {
    maxIterations: 60, maxDurationMs: 5000, settleMs: 10, boundaryQuietMs: 50, stepFraction: 0.7
  };
  PerplexityScraper.writeScrollTop = (container, top) => {
    oldWrite.call(PerplexityScraper, container, top);
    if (top >= 1300) {
      bottomWrites++;
      if (bottomWrites >= 2) changeRouteOnNextWait = true;
    }
  };
  PerplexityScraper.activeCapture = null;

  try {
    let response;
    const keepChannel = perplexityMessageListener(
      { command: 'EXTRACT_CONVERSATION' }, {}, value => { response = value; }
    );
    assert.equal(keepChannel, true);
    await PerplexityScraper.extract();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(response.success, true);
    assert.equal(response.data.metadata.url, originalHref);
    assert.equal(response.data.messages.length, 16);
    assert.equal(response.data.metadata.coverage.complete, false);
    assert.match(response.data.metadata.warnings.join(' '), /navigation occurred during Perplexity capture/i);
    assert.equal(fixture.scroller.style.getPropertyValue('overflow-anchor'), 'auto',
      'route change restores the saved style before finalizing partial coverage');
    assert.equal(fixture.scroller.style.getPropertyPriority('overflow-anchor'), 'important');
  } finally {
    global.location.href = originalHref;
    PerplexityScraper.wait = oldWait;
    PerplexityScraper.now = oldNow;
    PerplexityScraper.captureLimits = oldLimits;
    PerplexityScraper.writeScrollTop = oldWrite;
    PerplexityScraper.activeCapture = null;
  }
});
