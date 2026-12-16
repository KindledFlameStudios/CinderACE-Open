'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const diagnostic = require('../chatgpt-diagnostic.js');

function matchesAttributeSelector(node, selector) {
  const match = selector.match(/^\[([^=\]]+)(?:="([\s\S]*)")?\]$/);
  if (!match) return false;
  const name = match[1];
  const expected = match[2];
  const actual = node && node.getAttribute ? node.getAttribute(name) : null;
  return expected === undefined ? actual !== null : actual === expected;
}

function matchesDescendant(node, selector) {
  if (!node || !Array.isArray(node.children)) return [];
  const out = [];
  const visit = (child) => {
    if (matchesAttributeSelector(child, selector)) out.push(child);
    if (Array.isArray(child.children)) child.children.forEach(visit);
  };
  node.children.forEach(visit);
  return out;
}

function makeNode({
  tagName = 'DIV',
  attrs = {},
  textContent = '',
  parentElement = null,
  style = {},
  scrollTop = 0,
  scrollLeft = 0,
  scrollHeight = 100,
  clientHeight = 100,
  scrollWidth = 100,
  clientWidth = 100,
  rect,
  unknownScrollLeft = false,
  unknownScrollTop = false,
  onScroll
} = {}) {
  const node = {
    tagName,
    attrs: { ...attrs },
    textContent,
    parentElement,
    children: [],
    style: { ...style },
    isConnected: true,
    scrollHeight,
    clientHeight,
    scrollWidth,
    clientWidth,
    scrollCalls: 0,
    onScroll,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(node.attrs, name)
        ? node.attrs[name]
        : null;
    },
    querySelectorAll(selector) {
      if (
        selector.includes('div[class*="markdown"]') ||
        selector.includes('div[class*="prose"]')
      ) {
        return [];
      }
      if (selector === ':scope > div > div') return [];
      if (selector.startsWith('[')) return matchesDescendant(node, selector);
      return [];
    },
    getBoundingClientRect: rect === undefined ? undefined : () => rect,
    scrollTo(position, top) {
      node.scrollCalls++;
      if (typeof position === 'object' && position !== null) {
        if (position.left !== undefined && !unknownScrollLeft) {
          node.scrollLeft = position.left;
        }
        if (position.top !== undefined && !unknownScrollTop) {
          node.scrollTop = position.top;
        }
      } else {
        if (position !== undefined && !unknownScrollLeft) node.scrollLeft = position;
        if (top !== undefined && !unknownScrollTop) node.scrollTop = top;
      }
      if (typeof node.onScroll === 'function') node.onScroll();
    }
  };
  if (!unknownScrollLeft) node.scrollLeft = scrollLeft;
  if (!unknownScrollTop) node.scrollTop = scrollTop;
  return node;
}

function attach(parent, child) {
  child.parentElement = parent;
  parent.children.push(child);
}

function makeTurn(id, index, parent, attrs) {
  const turn = makeNode({
    tagName: 'SECTION',
    parentElement: parent,
    attrs: attrs || {
      'data-testid': id,
      'data-message-id': 'message-' + id,
      'data-message-author-role': index % 2 ? 'assistant' : 'user'
    },
    textContent: 'PRIVATE-CONVERSATION-BODY-' + id
  });
  if (parent) attach(parent, turn);
  return turn;
}

function makeFixture({
  initialIds = ['conversation-turn-0', 'conversation-turn-1'],
  dynamic,
  turnQuerySequence,
  turnQueryBehavior,
  innerScrollTop = 0,
  innerScrollLeft = 7,
  innerScrollHeight = 300,
  innerClientHeight = 100,
  innerScrollWidth = 600,
  innerClientWidth = 600,
  outerScrollTop = 111,
  outerScrollLeft = 9,
  outerScrollHeight = 500,
  outerClientHeight = 200,
  outerScrollWidth = 800,
  outerClientWidth = 800,
  documentScrollTop = 13,
  documentScrollLeft = 3,
  documentScrollable = false,
  documentScrollHeight = documentScrollable ? 2400 : 800,
  documentClientHeight = 800,
  windowScrollTop = 23,
  windowScrollHeight = null,
  windowClientHeight = null,
  unknownWindowLeft = false,
  unknownWindowTop = false,
  duplicateStableAttributes = false,
  lateIds = [],
  throwOnTimerCall,
  timerNow = 0,
  timerAdvance = 0,
  replaceInnerOnScroll = false,
  replacementScrollTop = 77,
  reconnectInnerAfterReplacement = false,
  replaceDocumentOnScroll = false,
  replacementDocumentScrollTop = 77,
  reconnectDocumentAfterReplacement = false,
  expandInnerOnBoundary = false,
  expandInnerOnOuterBoundary = false,
  expandedInnerScrollHeight = 300,
  resetInnerOnOuterScroll = false,
  resetInnerScrollTop = 40,
  onInnerRangeExpanded,
  ancestorLayerCount = 0
} = {}) {
  const html = makeNode({
    tagName: 'HTML',
    style: { overflowY: documentScrollable ? 'auto' : 'visible' },
    scrollTop: documentScrollTop,
    scrollLeft: documentScrollLeft,
    scrollHeight: documentScrollHeight,
    clientHeight: documentClientHeight,
    scrollWidth: 1200,
    clientWidth: 1200
  });
  const body = makeNode({ tagName: 'BODY', parentElement: html });
  attach(html, body);
  const outer = makeNode({
    tagName: 'DIV',
    parentElement: body,
    style: { overflowY: 'auto' },
    scrollTop: outerScrollTop,
    scrollLeft: outerScrollLeft,
    scrollHeight: outerScrollHeight,
    clientHeight: outerClientHeight,
    scrollWidth: outerScrollWidth,
    clientWidth: outerClientWidth
  });
  attach(body, outer);
  let innerParent = outer;
  const ancestorLayers = [];
  for (let index = 0; index < ancestorLayerCount; index++) {
    const layer = makeNode({
      tagName: 'DIV',
      parentElement: innerParent,
      style: { overflowY: 'visible', overflowX: 'visible' }
    });
    attach(innerParent, layer);
    innerParent = layer;
    ancestorLayers.push(layer);
  }

  const inner = makeNode({
    tagName: 'DIV',
    parentElement: innerParent,
    style: { overflowY: 'auto' },
    scrollTop: innerScrollTop,
    scrollLeft: innerScrollLeft,
    scrollHeight: innerScrollHeight,
    clientHeight: innerClientHeight,
    scrollWidth: innerScrollWidth,
    clientWidth: innerClientWidth
  });
  attach(innerParent, inner);

  let lateContainer;
  if (lateIds.length > 0) {
    lateContainer = makeNode({
      tagName: 'ASIDE',
      parentElement: outer,
      style: { overflowY: 'auto' },
      scrollTop: 19,
      scrollLeft: 4,
      scrollHeight: 1200,
      clientHeight: 100,
      scrollWidth: 700,
      clientWidth: 700
    });
    attach(outer, lateContainer);
  }

  const allTurns = initialIds.map((id, index) => {
    const parent = lateIds.includes(id) ? lateContainer : inner;
    return makeTurn(
      id,
      index,
      parent,
      duplicateStableAttributes
        ? {
          'data-testid': 'PRIVATE-DUPLICATE-TESTID',
          'data-message-id': 'PRIVATE-DUPLICATE-MESSAGE-ID',
          'data-message-author-role': index % 2 ? 'assistant' : 'user'
        }
        : undefined
    );
  });

  let currentTurns = allTurns.slice();
  const setCurrentTurns = (next) => {
    currentTurns = next;
    allTurns.forEach((turn) => {
      turn.isConnected = next.includes(turn);
    });
  };
  let replacementScroller = null;
  let replacementDocument = null;
  let innerReconnected = false;
  let documentReconnected = false;
  let innerRangeExpanded = false;
  let doc;
  const dynamicTurns = () => {
    if (
      reconnectInnerAfterReplacement &&
      replacementScroller &&
      !innerReconnected
    ) {
      innerReconnected = true;
      inner.isConnected = true;
    }
    if (
      reconnectDocumentAfterReplacement &&
      replacementDocument &&
      !documentReconnected
    ) {
      documentReconnected = true;
      html.isConnected = true;
      doc.scrollingElement = html;
    }
    if (typeof dynamic === 'function') {
      setCurrentTurns(dynamic(inner.scrollTop, allTurns, outer.scrollTop));
    }
    return currentTurns;
  };
  inner.onScroll = () => {
    dynamicTurns();
    if (
      expandInnerOnBoundary &&
      !innerRangeExpanded &&
      inner.scrollTop === 0
    ) {
      innerRangeExpanded = true;
      inner.scrollHeight = expandedInnerScrollHeight;
      if (typeof onInnerRangeExpanded === 'function') onInnerRangeExpanded();
      dynamicTurns();
    }
    if (replaceInnerOnScroll && !replacementScroller) {
      replacementScroller = makeNode({
        tagName: 'DIV',
        parentElement: outer,
        style: { overflowY: 'auto' },
        scrollTop: replacementScrollTop,
        scrollLeft: innerScrollLeft,
        scrollHeight: innerScrollHeight,
        clientHeight: innerClientHeight,
        scrollWidth: 600,
        clientWidth: 600
      });
      attach(outer, replacementScroller);
      inner.isConnected = false;
      replacementScroller.children = allTurns.slice();
      allTurns.forEach((turn) => { turn.parentElement = replacementScroller; });
    }
  };
  outer.onScroll = () => {
    dynamicTurns();
    if (resetInnerOnOuterScroll && inner.scrollTop === 0) {
      inner.scrollTop = resetInnerScrollTop;
      dynamicTurns();
    }
    if (
      expandInnerOnOuterBoundary &&
      !innerRangeExpanded &&
      inner.scrollTop === 0
    ) {
      innerRangeExpanded = true;
      inner.scrollHeight = expandedInnerScrollHeight;
      if (typeof onInnerRangeExpanded === 'function') onInnerRangeExpanded();
      dynamicTurns();
    }
  };

  let queryCalls = 0;
  let turnQueryCount = 0;
  const documentElement = html;
  documentElement.contains = (candidate) => {
    let current = candidate;
    while (current) {
      if (current === documentElement) return true;
      current = current.parentElement;
    }
    return false;
  };
  doc = {
    documentElement,
    body,
    scrollingElement: html,
    querySelectorAll(selector) {
      queryCalls++;
      const turns = dynamicTurns();
      if (selector === diagnostic.TURN_SELECTOR) {
        const queryNumber = turnQueryCount++;
        const sequenceEntry = Array.isArray(turnQuerySequence)
          ? turnQuerySequence[queryNumber]
          : undefined;
        const selected = typeof turnQueryBehavior === 'function'
          ? turnQueryBehavior({
            count: queryNumber,
            turns: turns.slice(),
            allTurns: allTurns.slice(),
            inner,
            outer
          })
          : sequenceEntry;
        if (selected === 'empty') return [];
        if (selected === 'error') throw new Error('forced turn query error');
        if (selected === 'first-two') return turns.slice(0, 2);
        if (Array.isArray(selected)) return selected.slice();
        return turns.slice();
      }
      if (selector.includes(':has(')) {
        const idMatch = selector.match(/data-message-id="([\s\S]*)"/);
        if (!idMatch) return [];
        return turns.filter((turn) => turn.getAttribute('data-message-id') === idMatch[1]);
      }
      if (selector.startsWith('[')) {
        return turns.filter((turn) => matchesAttributeSelector(turn, selector));
      }
      return [];
    }
  };
  html.onScroll = () => {
    if (replaceDocumentOnScroll && !replacementDocument) {
      replacementDocument = makeNode({
        tagName: 'HTML',
        parentElement: body,
        style: { overflowY: 'auto' },
        scrollTop: replacementDocumentScrollTop,
        scrollLeft: documentScrollLeft,
        scrollHeight: documentScrollHeight,
        clientHeight: documentClientHeight,
        scrollWidth: 1200,
        clientWidth: 1200
      });
      attach(body, replacementDocument);
      doc.scrollingElement = replacementDocument;
    }
  };

  const logs = [];
  const root = {
    document: doc,
    innerHeight: 800,
    getComputedStyle(element) { return element && element.style ? element.style : {}; },
    performance: { now() { return timerNow; } },
    console: { log(...args) { logs.push(args); } },
    setTimeout(callback) {
      root.__timerCalls++;
      if (throwOnTimerCall === root.__timerCalls) {
        throw new Error('forced test failure');
      }
      timerNow += timerAdvance;
      callback();
      return root.__timerCalls;
    },
    __timerCalls: 0
  };
  if (windowScrollHeight !== null) root.scrollHeight = windowScrollHeight;
  if (windowClientHeight !== null) root.clientHeight = windowClientHeight;
  if (!unknownWindowLeft) root.scrollX = 17;
  if (!unknownWindowTop) root.scrollY = windowScrollTop;
  root.scrollTo = (position, top) => {
    const left = typeof position === 'object' ? position.left : position;
    const nextTop = typeof position === 'object' ? position.top : top;
    if (!unknownWindowLeft && left !== undefined) root.scrollX = left;
    if (!unknownWindowTop && nextTop !== undefined) root.scrollY = nextTop;
  };

  return {
    root,
    doc,
    html,
    body,
    outer,
    inner,
    lateContainer,
    ancestorLayers,
    allTurns,
    logs,
    get replacementScroller() { return replacementScroller; },
    get replacementDocument() { return replacementDocument; },
    get queryCalls() { return queryCalls; },
    get turnQueryCount() { return turnQueryCount; }
  };
}

test('stable selector escaping remains a pure helper seam', () => {
  const calls = [];
  const cssApi = {
    escape(value) {
      calls.push(value);
      return 'escaped-value';
    }
  };

  assert.equal(
    diagnostic.escapeCss('conversation "turn" 1', cssApi),
    'escaped-value'
  );
  assert.deepEqual(calls, ['conversation "turn" 1']);
});

test('zero and error fresh queries are indeterminate, not replacements', () => {
  for (const freshQueryAfter of [
    {
      unique: false,
      queryError: null,
      matchCount: 0,
      reason: 'no-match'
    },
    {
      unique: false,
      queryError: 'query-error',
      matchCount: null,
      reason: 'query-error'
    }
  ]) {
    const status = diagnostic.classifyObservation({
      isConnectedBefore: true,
      isConnectedAfter: true,
      freshQueryBefore: {
        unique: true,
        queryError: null,
        matchCount: 1,
        sameNode: true,
        reason: null
      },
      freshQueryAfter
    });
    assert.equal(status.indeterminate, true);
    assert.equal(status.replaced, false);
    assert.equal(status.missing, freshQueryAfter.matchCount === 0);
  }
});

test('run emits no raw page, title, content, identifiers, or selectors', async () => {
  const rawIdA = 'PRIVATE-CONTENT-ID-ALPHA';
  const rawIdB = 'PRIVATE-CONTENT-ID-BETA';
  const fixture = makeFixture({
    initialIds: [rawIdA, rawIdB]
  });
  let titleReads = 0;
  let locationReads = 0;
  Object.defineProperty(fixture.doc, 'title', {
    get() {
      titleReads++;
      return 'PRIVATE-TITLE-DO-NOT-EMIT';
    }
  });
  Object.defineProperty(fixture.root, 'location', {
    get() {
      locationReads++;
      return { href: 'https://example.invalid/private/conversation?secret=1#hash' };
    }
  });

  const report = await diagnostic.run(fixture.root);
  const serialized = JSON.stringify(report) + JSON.stringify(fixture.logs);
  assert.equal(titleReads, 0);
  assert.equal(locationReads, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(report, 'url'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(report, 'title'), false);
  assert.match(report.privacy.pageLocation, /omitted/);
  assert.match(report.privacy.documentTitle, /omitted/);
  assert.match(report.privacy.stableDomIdentifiers, /opaque labels/);
  assert.match(report.privacy.rawSelectors, /omitted/);
  assert.doesNotMatch(serialized, new RegExp(rawIdA));
  assert.doesNotMatch(serialized, new RegExp(rawIdB));
  assert.doesNotMatch(serialized, /PRIVATE-CONVERSATION-BODY/);
  assert.doesNotMatch(serialized, /data-message-id="/);
  assert.doesNotMatch(serialized, /data-testid="/);
  assert.ok(report.initial.turns.every((turn) => /^turn-\d+$/.test(turn.id)));
  assert.ok(report.windows.every((window) => window.mountedIds.every((id) => /^turn-\d+$/.test(id))));
});

test('run captures and restores every nested scroll ancestor', async () => {
  const fixture = makeFixture({ innerScrollTop: 120 });
  const original = {
    innerTop: fixture.inner.scrollTop,
    innerLeft: fixture.inner.scrollLeft,
    outerTop: fixture.outer.scrollTop,
    outerLeft: fixture.outer.scrollLeft,
    documentTop: fixture.html.scrollTop,
    documentLeft: fixture.html.scrollLeft,
    windowX: fixture.root.scrollX,
    windowY: fixture.root.scrollY
  };

  const report = await diagnostic.run(fixture.root);
  assert.ok(report.scrollContainers.filter((entry) => entry.kind === 'element').length >= 2);
  assert.equal(fixture.inner.scrollTop, original.innerTop);
  assert.equal(fixture.inner.scrollLeft, original.innerLeft);
  assert.equal(fixture.outer.scrollTop, original.outerTop);
  assert.equal(fixture.outer.scrollLeft, original.outerLeft);
  assert.equal(fixture.html.scrollTop, original.documentTop);
  assert.equal(fixture.html.scrollLeft, original.documentLeft);
  assert.equal(fixture.root.scrollX, original.windowX);
  assert.equal(fixture.root.scrollY, original.windowY);
  assert.equal(report.restoration.settleCompleted, true);
  assert.equal(report.restoration.verificationComplete, true);
  assert.equal(report.restoration.restored, true);
  assert.ok(report.restoration.states.every((state) => state.capturedBeforeTraversal));
  assert.ok(report.restoration.states.every((state) => state.left.observable && state.top.observable));
});

test('run refuses restored=true when a coordinate is unknown', async () => {
  const fixture = makeFixture({ unknownWindowLeft: true });
  const report = await diagnostic.run(fixture.root);
  const windowState = report.restoration.states.find((state) => state.kind === 'window');
  assert.ok(windowState);
  assert.equal(windowState.left.observable, false);
  assert.equal(windowState.left.equal, false);
  assert.equal(report.restoration.verificationComplete, false);
  assert.equal(report.restoration.restored, false);
});

test('run probes upward first from a positive maximum, discovers older IDs, and exhausts both directions', async () => {
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-NEWER-ID-A',
      'PRIVATE-NEWER-ID-B',
      'PRIVATE-OLDER-ID-A',
      'PRIVATE-OLDER-ID-B'
    ],
    innerScrollTop: 200,
    dynamic(top, turns) {
      if (top >= 160) return [turns[0], turns[1]];
      if (top >= 80) return [turns[1], turns[2]];
      return [turns[2], turns[3]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.deepEqual(report.movement.directionOrder, ['upward', 'downward']);
  assert.equal(report.windows[1].direction, 'upward');
  assert.equal(report.movement.upward.movementOccurred, true);
  assert.equal(report.movement.upward.status, 'newly-mounted-older-ids-discovered');
  assert.equal(report.movement.upward.newlyMountedOlderIds.length, 2);
  assert.equal(report.movement.downward.movementOccurred, true);
  assert.equal(report.movement.upward.exhausted, true);
  assert.equal(report.movement.downward.exhausted, true);
  assert.equal(report.movement.bothDirectionsProbed, true);
  assert.equal(report.movement.bothDirectionsExhausted, true);
  assert.equal(report.execution.stopReason, 'both-directions-exhausted');
  assert.ok(report.movement.newlyMountedStableIds.every((id) => /^turn-\d+$/.test(id)));
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-(?:NEWER|OLDER)-ID/);
});

test('run distinguishes upward movement with no mounted-window change', async () => {
  const fixture = makeFixture({
    innerScrollTop: 200,
    dynamic(_top, turns) {
      return [turns[0], turns[1]];
    }
  });
  const report = await diagnostic.run(fixture.root);
  assert.equal(report.movement.upward.movementOccurred, true);
  assert.equal(report.movement.upward.mountedWindowChanged, false);
  assert.equal(report.movement.upward.status, 'moved-no-window-change');
  assert.equal(report.movement.upward.exhausted, true);
  assert.equal(report.movement.downward.exhausted, true);
  assert.equal(report.movement.bothDirectionsExhausted, true);
});

test('run probes the farther vertical scroller when the inner scroller has no range', async () => {
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-NESTED-NEWER-A',
      'PRIVATE-NESTED-NEWER-B',
      'PRIVATE-NESTED-OLDER-A',
      'PRIVATE-NESTED-OLDER-B'
    ],
    innerScrollTop: 0,
    innerScrollHeight: 100,
    innerClientHeight: 100,
    outerScrollTop: 200,
    outerScrollHeight: 500,
    outerClientHeight: 200,
    dynamic(_innerTop, turns, outerTop) {
      if (outerTop >= 160) return [turns[0], turns[1]];
      if (outerTop >= 80) return [turns[1], turns[2]];
      return [turns[2], turns[3]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(fixture.outer.scrollCalls > fixture.inner.scrollCalls);
  assert.ok(report.observations.every((observation) => {
    return observation.controlledScroll.targetKey !== 'scroll-001';
  }));
  assert.equal(report.movement.upward.movementOccurred, true);
  assert.equal(report.movement.upward.status, 'newly-mounted-older-ids-discovered');
  assert.equal(report.movement.newlyMountedOlderIds.length, 2);
  assert.ok(report.observations.some((observation) => {
    return observation.direction === 'upward' &&
      observation.controlledScroll.targetKey === 'scroll-002';
  }));
});

test('replaced conversation scroller fails closed and does not claim restoration', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-REPLACE-A', 'PRIVATE-REPLACE-B'],
    innerScrollTop: 120,
    replaceInnerOnScroll: true,
    replacementScrollTop: 77
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(fixture.replacementScroller);
  assert.equal(fixture.replacementScroller.scrollTop, 77);
  assert.equal(report.execution.stopReason, 'restoration-hazard');
  assert.equal(report.restoration.failClosed, true);
  assert.equal(report.restoration.hazard.reason, 'captured-scroll-target-disconnected');
  assert.equal(report.restoration.verificationComplete, false);
  assert.equal(report.restoration.restored, false);
  assert.ok(report.restoration.states.some((state) => {
    return state.kind === 'element' && state.connectedAtVerification === false;
  }));
  assert.equal(report.movement.bothDirectionsExhausted, false);
});

test('late scroll targets are reported but never moved and initial restoration remains verifiable', async () => {
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-LATE-NEWER-A',
      'PRIVATE-LATE-NEWER-B',
      'PRIVATE-LATE-OLDER-A',
      'PRIVATE-LATE-OLDER-B'
    ],
    lateIds: ['PRIVATE-LATE-OLDER-B'],
    innerScrollTop: 200,
    dynamic(top, turns) {
      if (top >= 160) return [turns[0], turns[1]];
      if (top >= 80) return [turns[1], turns[2]];
      return [turns[2], turns[3]];
    }
  });
  const report = await diagnostic.run(fixture.root);
  assert.ok(report.lateScrollTargets.length > 0);
  assert.ok(report.lateScrollTargets.every((target) => {
    return target.capturedBeforeTraversal === false && target.eligibleForMovement === false;
  }));
  assert.equal(report.targetRegistry.frozenBeforeTraversal, true);
  assert.equal(report.targetRegistry.lateTargetsNeverMoved, true);
  assert.equal(fixture.lateContainer.scrollCalls, 0);
  assert.ok(report.observations.every((observation) => {
    return !String(observation.controlledScroll.targetKey || '').startsWith('late-');
  }));
  assert.equal(report.scrollContainers[0].kind, 'element');
  assert.ok(report.restoration.states.every((state) => {
    return state.capturedBeforeTraversal && state.left.observable && state.top.observable;
  }));
  assert.equal(report.restoration.verificationComplete, true);
  assert.equal(report.restoration.restored, true);
});

test('no-movement two-node result is explicitly inconclusive', async () => {
  const fixture = makeFixture({
    innerScrollTop: 0,
    innerScrollHeight: 100,
    innerClientHeight: 100,
    outerScrollTop: 0,
    outerScrollHeight: 200,
    outerClientHeight: 200,
    innerScrollWidth: 100,
    innerClientWidth: 100
  });
  const report = await diagnostic.run(fixture.root);
  assert.equal(report.initialTurnCount, 2);
  assert.equal(report.movement.upward.status, 'unavailable');
  assert.equal(report.movement.upward.unavailableReason, 'vertical-movement-unavailable');
  assert.equal(report.movement.onlyInitialTwoNodesObserved, true);
  assert.equal(report.movement.noMovementEvidence, true);
  assert.equal(report.movement.inconclusive, true);
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.match(report.movement.noMovementInterpretation, /inconclusive/);
  assert.notEqual(report.movement.assessment, 'virtualization-absent');
  assert.equal(report.movement.bothDirectionsProbed, true);
  assert.equal(report.movement.bothDirectionsExhausted, false);
});

test('horizontal-only ranges never create directional exhaustion or movement', async () => {
  const fixture = makeFixture({
    innerScrollTop: 0,
    innerScrollLeft: 7,
    innerScrollHeight: 100,
    innerClientHeight: 100,
    innerScrollWidth: 900,
    innerClientWidth: 100,
    outerScrollTop: 0,
    outerScrollLeft: 9,
    outerScrollHeight: 200,
    outerClientHeight: 200,
    outerScrollWidth: 900,
    outerClientWidth: 200
  });
  const originalInnerLeft = fixture.inner.scrollLeft;
  const originalOuterLeft = fixture.outer.scrollLeft;
  const report = await diagnostic.run(fixture.root);

  assert.equal(fixture.inner.scrollLeft, originalInnerLeft);
  assert.equal(fixture.outer.scrollLeft, originalOuterLeft);
  assert.equal(report.movement.bothDirectionsExhausted, false);
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.equal(report.movement.upward.movementOpportunityVerified, false);
  assert.equal(report.movement.downward.movementOpportunityVerified, false);
});

test('ambiguous stable selector is indeterminate, never replaced', async () => {
  const fixture = makeFixture({
    duplicateStableAttributes: true,
    innerScrollTop: 120
  });
  const report = await diagnostic.run(fixture.root);
  assert.ok(report.summary.indeterminate.count > 0);
  assert.equal(report.summary.replaced.count, 0);
  const observation = report.observations[0];
  assert.equal(observation.freshQuery.after.indeterminate, true);
  assert.equal(observation.freshQuery.after.matchCount, 2);
  assert.equal(observation.status.replaced, false);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'selector-indeterminacy-present'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-DUPLICATE-(?:TESTID|MESSAGE-ID)/);
});

test('run terminates at the iteration bound while probing both directions', async () => {
  const fixture = makeFixture({
    innerScrollTop: 500000,
    innerScrollHeight: 100000000,
    innerClientHeight: 1,
    innerScrollWidth: 100,
    innerClientWidth: 100
  });
  const report = await diagnostic.run(fixture.root);
  assert.equal(report.execution.attemptedIterations, diagnostic.LIMITS.maxIterations);
  assert.equal(report.execution.iterationBoundReached, true);
  assert.equal(report.execution.stopReason, 'maxIterations');
  assert.ok(report.execution.elapsedMs <= diagnostic.LIMITS.maxDurationMs);
  assert.equal(report.movement.bothDirectionsProbed, true);
  assert.ok(report.windows.length <= 1 + diagnostic.LIMITS.maxIterations * 2);
});

test('forced probe failure still restores scroll state in finally', async () => {
  const fixture = makeFixture({
    innerScrollTop: 120,
    throwOnTimerCall: 1
  });
  const originalInnerTop = fixture.inner.scrollTop;
  const report = await diagnostic.run(fixture.root);
  assert.equal(report.error, 'diagnostic-error');
  assert.equal(report.execution.stopReason, 'error');
  assert.equal(fixture.inner.scrollTop, originalInnerTop);
  assert.equal(report.restoration.attempted, true);
  assert.equal(report.restoration.settleCompleted, true);
  assert.equal(report.restoration.restored, true);
});

test('late settle callbacks report incomplete timing and soft-bound overrun', async () => {
  const fixture = makeFixture({
    innerScrollTop: 120,
    timerAdvance: diagnostic.LIMITS.maxDurationMs + 100
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(report.observations.length > 0);
  assert.equal(report.observations[0].controlledScroll.settleCompleted, false);
  assert.equal(report.execution.timeBoundExceeded, true);
  assert.equal(report.restoration.settleCompleted, false);
});

test('no-document execution computes timeBoundExceeded from elapsed time', async () => {
  const times = [0, diagnostic.LIMITS.maxDurationMs + 1];
  const logs = [];
  const report = await diagnostic.run({
    document: null,
    performance: {
      now() {
        const value = times.shift();
        return value === undefined ? diagnostic.LIMITS.maxDurationMs + 1 : value;
      }
    },
    console: { log(...args) { logs.push(args); } }
  });

  assert.equal(report.execution.elapsedMs, diagnostic.LIMITS.maxDurationMs + 1);
  assert.equal(report.execution.timeBoundExceeded, true);
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE/);
});

test('replaced document scrolling target fails closed and reports the active replacement', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-DOCUMENT-REPLACE-A', 'PRIVATE-DOCUMENT-REPLACE-B'],
    innerScrollHeight: 100,
    innerClientHeight: 100,
    outerScrollTop: 0,
    outerScrollHeight: 200,
    outerClientHeight: 200,
    documentScrollable: true,
    documentScrollTop: 200,
    documentScrollHeight: 500,
    documentClientHeight: 100,
    replaceDocumentOnScroll: true,
    replacementDocumentScrollTop: 77
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(fixture.replacementDocument);
  assert.equal(fixture.doc.scrollingElement, fixture.replacementDocument);
  assert.equal(fixture.replacementDocument.scrollTop, 77);
  assert.equal(report.restoration.failClosed, true);
  assert.equal(report.restoration.verificationComplete, false);
  assert.equal(report.restoration.restored, false);
  assert.equal(report.restoration.hazard.reason, 'captured-document-scroll-target-replaced');
  assert.equal(report.restoration.hazard.phase, 'after-probe');
  const documentTarget = report.scrollContainers.find((entry) => entry.kind === 'document');
  assert.equal(documentTarget.connectivity.final, false);
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.equal(report.movement.bothDirectionsExhausted, false);
});

test('latched scroller hazard stays failed closed after the captured target reconnects', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-RECONNECT-A', 'PRIVATE-RECONNECT-B'],
    innerScrollTop: 120,
    replaceInnerOnScroll: true,
    reconnectInnerAfterReplacement: true
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(fixture.replacementScroller);
  assert.equal(fixture.inner.isConnected, true);
  assert.equal(report.restoration.failClosed, true);
  assert.equal(report.restoration.verificationComplete, false);
  assert.equal(report.restoration.restored, false);
  assert.equal(report.restoration.hazard.reason, 'captured-scroll-target-disconnected');
  const hazardousState = report.restoration.states.find((state) => {
    return state.key === report.restoration.hazard.targetKey;
  });
  assert.ok(hazardousState);
  assert.equal(hazardousState.restored, false);
  assert.equal(report.movement.assessment, 'inconclusive');
});

test('late targets invalidate an otherwise complete movement conclusion', async () => {
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-LATE-GATE-NEWER-A',
      'PRIVATE-LATE-GATE-NEWER-B',
      'PRIVATE-LATE-GATE-OLDER-A',
      'PRIVATE-LATE-GATE-OLDER-B'
    ],
    lateIds: ['PRIVATE-LATE-GATE-OLDER-B'],
    innerScrollTop: 200,
    dynamic(top, turns) {
      if (top >= 160) return [turns[0], turns[1]];
      if (top >= 80) return [turns[1], turns[2]];
      return [turns[2], turns[3]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(report.lateScrollTargets.length > 0);
  assert.ok(report.movement.assessmentGate.reasons.includes('late-scroll-targets-present'));
  assert.equal(report.movement.bothDirectionsExhausted, false);
  assert.equal(report.movement.inconclusive, true);
  assert.equal(report.movement.assessment, 'inconclusive');
});

test('unknown pre-captured vertical range invalidates the overall conclusion', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-UNKNOWN-RANGE-A', 'PRIVATE-UNKNOWN-RANGE-B'],
    innerScrollHeight: null,
    innerClientHeight: null,
    outerScrollTop: 0,
    outerScrollHeight: 200,
    outerClientHeight: 200,
    documentScrollable: true,
    documentScrollTop: 120,
    documentScrollHeight: 400,
    documentClientHeight: 100
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(report.movement.targetValidity.unknownRangeTargetKeys.includes('scroll-001'));
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'pre-captured-target-vertical-range-unknown'
  ));
  assert.equal(report.movement.bothDirectionsExhausted, false);
  assert.equal(report.movement.upward.exhausted, false);
  assert.equal(report.movement.downward.exhausted, false);
  assert.equal(report.movement.assessment, 'inconclusive');
});

test('horizontal-only conversation topology blocks a vertically scrollable document conclusion', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-HORIZONTAL-CONVERSATION-A', 'PRIVATE-HORIZONTAL-CONVERSATION-B'],
    innerScrollHeight: 100,
    innerClientHeight: 100,
    innerScrollWidth: 900,
    innerClientWidth: 100,
    outerScrollTop: 0,
    outerScrollHeight: 200,
    outerClientHeight: 200,
    documentScrollable: true,
    documentScrollTop: 120,
    documentScrollHeight: 400,
    documentClientHeight: 100
  });
  const originalInnerLeft = fixture.inner.scrollLeft;
  const report = await diagnostic.run(fixture.root);

  assert.equal(fixture.inner.scrollLeft, originalInnerLeft);
  assert.ok(report.movement.targetValidity.conversationTopologyTargetKeys.includes('scroll-001'));
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'conversation-vertical-topology-unobservable'
  ));
  assert.equal(report.movement.bothDirectionsExhausted, false);
  assert.equal(report.movement.upward.exhausted, false);
  assert.equal(report.movement.downward.exhausted, false);
  assert.equal(report.movement.assessment, 'inconclusive');
});

test('independently observable document and window ranges are both probed', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-PAGE-RANGE-A', 'PRIVATE-PAGE-RANGE-B'],
    innerScrollTop: 0,
    innerScrollHeight: 100,
    innerClientHeight: 100,
    outerScrollTop: 0,
    outerScrollHeight: 200,
    outerClientHeight: 200,
    documentScrollTop: 200,
    documentScrollHeight: 500,
    documentClientHeight: 100,
    windowScrollTop: 300,
    windowScrollHeight: 1200,
    windowClientHeight: 100
  });
  const report = await diagnostic.run(fixture.root);
  const documentTarget = report.scrollContainers.find((entry) => entry.kind === 'document');
  const windowTarget = report.scrollContainers.find((entry) => entry.kind === 'window');

  assert.ok(documentTarget);
  assert.ok(windowTarget);
  assert.equal(documentTarget.duplicateOf, null);
  assert.equal(windowTarget.duplicateOf, null);
  assert.equal(documentTarget.directionState.upward.probed, true);
  assert.equal(documentTarget.directionState.downward.probed, true);
  assert.equal(windowTarget.directionState.upward.probed, true);
  assert.equal(windowTarget.directionState.downward.probed, true);
  assert.equal(report.movement.bothDirectionsExhausted, true);
});

test('restoration-only deadline overrun invalidates movement assessment', async () => {
  const fixture = makeFixture({
    innerScrollHeight: 100,
    innerClientHeight: 100,
    outerScrollTop: 0,
    outerScrollHeight: 200,
    outerClientHeight: 200,
    timerAdvance: diagnostic.LIMITS.maxDurationMs + 100
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.restoration.settleCompleted, false);
  assert.equal(report.restoration.settleWaitMs, diagnostic.LIMITS.maxDurationMs + 100);
  assert.equal(report.execution.timeBoundExceeded, true);
  assert.ok(report.movement.assessmentGate.reasons.includes('time-bound-exceeded'));
  assert.equal(report.movement.bothDirectionsExhausted, false);
  assert.equal(report.movement.assessment, 'inconclusive');
});

test('zero successful initial turns stop traversal and remain explicitly inconclusive', async () => {
  const fixture = makeFixture({
    initialIds: [],
    documentScrollable: true,
    documentScrollTop: 120,
    documentScrollHeight: 1000,
    documentClientHeight: 100
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.initial.queryError, null);
  assert.equal(report.initialTurnCount, 0);
  assert.equal(report.execution.attemptedIterations, 0);
  assert.equal(report.execution.stopReason, 'no-initial-mounted-turns');
  assert.equal(report.movement.bothDirectionsExhausted, false);
  assert.equal(report.movement.assessmentGate.valid, false);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'no-initial-mounted-turns'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(
    report.movement.assessment,
    /no-mounted-window-change-after-bidirectional-exhaustion/
  );
  assert.match(report.movement.noMovementInterpretation, /not a loaded conversation/);
});

test('equal-valued independent document and window surfaces remain independently probeable', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-EQUAL-SURFACE-A', 'PRIVATE-EQUAL-SURFACE-B'],
    innerScrollHeight: 100,
    innerClientHeight: 100,
    outerScrollTop: 0,
    outerScrollHeight: 200,
    outerClientHeight: 200,
    documentScrollTop: 80,
    documentScrollHeight: 400,
    documentClientHeight: 100,
    windowScrollTop: 80,
    windowScrollHeight: 400,
    windowClientHeight: 100
  });
  const report = await diagnostic.run(fixture.root);
  const documentTarget = report.scrollContainers.find((entry) => entry.kind === 'document');
  const windowTarget = report.scrollContainers.find((entry) => entry.kind === 'window');

  assert.ok(documentTarget);
  assert.ok(windowTarget);
  assert.equal(documentTarget.duplicateOf, null);
  assert.equal(windowTarget.duplicateOf, null);
  assert.equal(documentTarget.directionState.upward.probed, true);
  assert.equal(documentTarget.directionState.downward.probed, true);
  assert.equal(windowTarget.directionState.upward.probed, true);
  assert.equal(windowTarget.directionState.downward.probed, true);
  assert.ok(report.observations.some((observation) => {
    return observation.controlledScroll.targetKey === documentTarget.key;
  }));
  assert.ok(report.observations.some((observation) => {
    return observation.controlledScroll.targetKey === windowTarget.key;
  }));
});

test('opaque labels remain unique through more than 1000 unstable nodes', () => {
  const labels = diagnostic.createOpaqueLabels();
  const rawIdentifiers = Array.from(
    { length: 1205 },
    (_, index) => 'PRIVATE-UNSTABLE-NODE-' + String(index)
  );
  const publicLabels = rawIdentifiers.map((rawIdentifier) => {
    return labels.labelFor({ rawIdentifier });
  });

  assert.equal(new Set(publicLabels).size, rawIdentifiers.length);
  assert.equal(publicLabels[0], 'turn-0001');
  assert.equal(publicLabels[999], 'turn-1000');
  assert.equal(publicLabels[1000], 'turn-1001');
  assert.equal(publicLabels[publicLabels.length - 1], 'turn-1205');
  assert.doesNotMatch(JSON.stringify(publicLabels), /PRIVATE-UNSTABLE-NODE/);
});

test('truncated mounted windows invalidate assessment and target completeness', async () => {
  const ids = Array.from({ length: 61 }, (_, index) => 'PRIVATE-TRUNCATED-TURN-' + String(index));
  const fixture = makeFixture({
    initialIds: ids,
    lateIds: [ids[60]],
    innerScrollTop: 120
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.initial.mountedCount, 61);
  assert.equal(report.initial.truncated, true);
  assert.ok(report.movement.targetValidity.windowTruncationPhases.length > 0);
  assert.ok(report.movement.assessmentGate.reasons.includes('mounted-window-truncated'));
  assert.equal(report.movement.assessmentGate.valid, false);
  assert.equal(report.movement.bothDirectionsExhausted, false);
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-TRUNCATED-TURN/);
});

test('transient empty traversal windows are indeterminate, not virtualization evidence', async () => {
  let emptyReads = 0;
  const fixture = makeFixture({
    initialIds: ['PRIVATE-EMPTY-A', 'PRIVATE-EMPTY-B', 'PRIVATE-EMPTY-C'],
    innerScrollTop: 120,
    dynamic(top, turns) {
      if (top !== 120 && emptyReads < 2) {
        emptyReads++;
        return [];
      }
      return [turns[0], turns[1]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(report.movement.targetValidity.transientEmptyPhases.length > 0);
  assert.ok(report.movement.assessmentGate.reasons.includes('transient-empty-window'));
  assert.equal(report.movement.assessmentGate.valid, false);
  assert.equal(report.movement.mountedWindowChanged, false);
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.equal(report.execution.stopReason, 'transient-empty-window');
});

test('vertical range expansion reopens boundary exhaustion or remains inconclusive', async () => {
  let expanded = false;
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-RANGE-NEWER-A',
      'PRIVATE-RANGE-NEWER-B',
      'PRIVATE-RANGE-OLDER-A',
      'PRIVATE-RANGE-OLDER-B'
    ],
    innerScrollTop: 120,
    innerScrollHeight: 220,
    innerClientHeight: 100,
    outerScrollTop: 120,
    expandInnerOnOuterBoundary: true,
    expandedInnerScrollHeight: 360,
    onInnerRangeExpanded() { expanded = true; },
    dynamic(top, turns) {
      if (expanded) return [turns[2], turns[3]];
      return [turns[0], turns[1]];
    }
  });
  const report = await diagnostic.run(fixture.root);
  const innerTarget = report.scrollContainers.find((entry) => entry.key === 'scroll-001');
  const upward = innerTarget && innerTarget.directionState.upward;

  assert.equal(expanded, true);
  assert.ok(upward);
  assert.ok(
    report.movement.newlyMountedOlderIds.length > 0 ||
    report.movement.inconclusive
  );
  assert.notEqual(
    report.movement.assessment,
    report.movement.newlyMountedOlderIds.length > 0
      ? 'no-mounted-window-change-after-bidirectional-exhaustion'
      : 'mounted-window-change-observed'
  );
});

test('an invalid initial discovery probe gates a later healthy initial window', async () => {
  const ids = Array.from(
    { length: 61 },
    (_, index) => 'PRIVATE-INITIAL-PROBE-TURN-' + String(index)
  );
  const fixture = makeFixture({
    initialIds: ids,
    innerScrollTop: 120,
    turnQuerySequence: [
      'all',
      ...Array.from({ length: 150 }, () => 'first-two')
    ]
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.initialDiscovery.mountedCount, 61);
  assert.equal(report.initialDiscovery.sampledCount, diagnostic.LIMITS.maxTurns);
  assert.equal(report.initialDiscovery.truncated, true);
  assert.equal(report.initial.mountedCount, 2);
  assert.equal(report.initial.truncated, false);
  assert.ok(report.movement.targetValidity.initialDiscoveryIssuePhases.some(
    (phase) => phase.endsWith(':truncated')
  ));
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'initial-discovery-truncated'
  ));
  assert.equal(report.movement.assessmentGate.valid, false);
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-INITIAL-PROBE-TURN/);
});

test('empty and failed initial discovery probes remain invalid after recovery', async () => {
  for (const mode of ['empty', 'error']) {
    const fixture = makeFixture({
      initialIds: ['PRIVATE-FIRST-QUERY-A', 'PRIVATE-FIRST-QUERY-B'],
      innerScrollTop: 120,
      turnQuerySequence: [
        mode,
        ...Array.from({ length: 150 }, () => 'first-two')
      ]
    });
    const report = await diagnostic.run(fixture.root);

    assert.equal(report.initial.mountedCount, 2);
    assert.equal(report.initialDiscovery.mountedCount, mode === 'empty' ? 0 : null);
    assert.equal(
      report.initialDiscovery.queryError,
      mode === 'error' ? 'query-error' : null
    );
    const issueSuffix = mode === 'error' ? ':query-error' : ':empty';
    assert.ok(report.movement.targetValidity.initialDiscoveryIssuePhases.some(
      (phase) => phase.endsWith(issueSuffix)
    ));
    assert.ok(report.movement.assessmentGate.reasons.includes(
      'initial-discovery-snapshot-invalid'
    ));
    assert.equal(report.movement.assessmentGate.valid, false);
    assert.equal(report.movement.assessment, 'inconclusive');
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE-FIRST-QUERY/);
  }
});

test('invalid final snapshots gate movement assessment', async () => {
  for (const mode of ['empty', 'error']) {
    const fixture = makeFixture({
      initialIds: ['PRIVATE-FINAL-QUERY-A', 'PRIVATE-FINAL-QUERY-B'],
      innerScrollTop: 120,
      turnQueryBehavior({ count, turns }) {
        return count >= 20 ? mode : turns;
      }
    });
    const report = await diagnostic.run(fixture.root);

    assert.equal(report.finalWindow.mountedCount, mode === 'empty' ? 0 : null);
    assert.equal(
      report.finalWindow.queryError,
      mode === 'error' ? 'query-error' : null
    );
    const issueSuffix = mode === 'error' ? ':query-error' : ':empty';
    assert.ok(report.movement.targetValidity.finalWindowIssuePhases.some(
      (phase) => phase.endsWith(issueSuffix)
    ));
    assert.ok(report.movement.assessmentGate.reasons.includes(
      'final-window-invalid'
    ));
    assert.equal(report.movement.assessmentGate.valid, false);
    assert.equal(report.movement.assessment, 'inconclusive');
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE-FINAL-QUERY/);
  }
});

test('cumulative mounted census overflow is bounded and inconclusive', async () => {
  const ids = Array.from(
    { length: 130 },
    (_, index) => 'PRIVATE-CENSUS-TURN-' + String(index)
  );
  const fixture = makeFixture({
    initialIds: ids,
    innerScrollTop: 5000,
    innerScrollHeight: 100000,
    innerClientHeight: 100,
    outerScrollTop: 0,
    outerScrollHeight: 100,
    outerClientHeight: 100,
    turnQueryBehavior({ count, allTurns }) {
      if (count < 2) return allTurns.slice(0, 2);
      const start = Math.min(allTurns.length - 2, (count - 1) * 2);
      return allTurns.slice(start, start + 2);
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.census.capacityExceeded, true);
  assert.ok(report.census.overflowCount > 0);
  assert.ok(report.census.overflowCount <= diagnostic.LIMITS.maxTurns + 1);
  assert.ok(report.movement.targetValidity.censusCapacityExceeded);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'stable-identity-census-overflow'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-CENSUS-TURN/);
});

test('same-range boundary resets are reprobed instead of trusted as stale exhaustion', async () => {
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-RESET-NEWER-A',
      'PRIVATE-RESET-NEWER-B',
      'PRIVATE-RESET-OLDER-A',
      'PRIVATE-RESET-OLDER-B'
    ],
    innerScrollTop: 120,
    innerScrollHeight: 220,
    innerClientHeight: 100,
    outerScrollTop: 120,
    outerScrollHeight: 500,
    outerClientHeight: 200,
    resetInnerOnOuterScroll: true,
    resetInnerScrollTop: 40,
    dynamic(top, turns) {
      return top <= 40 ? [turns[2], turns[3]] : [turns[0], turns[1]];
    }
  });
  const report = await diagnostic.run(fixture.root);
  const innerTarget = report.scrollContainers.find((entry) => entry.key === 'scroll-001');
  const upward = innerTarget && innerTarget.directionState.upward;

  assert.ok(upward);
  assert.ok(upward.boundaryResetCount > 0);
  assert.equal(upward.reprobePending, false);
  assert.ok(
    upward.probeCount > 2 || report.movement.assessment === 'inconclusive'
  );
  assert.notEqual(
    report.movement.assessment,
    'no-mounted-window-change-after-bidirectional-exhaustion'
  );
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-RESET-/);
});

test('cumulative census includes initial discovery identities before later identities', async () => {
  const ids = Array.from(
    { length: 61 },
    (_, index) => 'PRIVATE-DISCOVERY-CENSUS-' + String(index)
  );
  const fixture = makeFixture({
    initialIds: ids,
    innerScrollTop: 120,
    turnQueryBehavior({ count, allTurns }) {
      if (count === 0) return allTurns.slice(0, 60);
      if (count === 3) return [allTurns[60]];
      return allTurns.slice(0, 2);
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.initialDiscovery.sampledCount, 60);
  assert.equal(report.census.uniqueStableIdentityCount, 60);
  assert.equal(report.census.capacityExceeded, true);
  assert.ok(report.census.overflowCount > 0);
  assert.ok(report.movement.targetValidity.censusCapacityExceeded);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'stable-identity-census-overflow'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-DISCOVERY-CENSUS-/);
});

test('cumulative census includes identities appearing only in finalWindow', async () => {
  const ids = Array.from(
    { length: 61 },
    (_, index) => 'PRIVATE-FINAL-CENSUS-' + String(index)
  );
  const fixture = makeFixture({
    initialIds: ids,
    innerScrollHeight: 100,
    innerClientHeight: 100,
    outerScrollHeight: 200,
    outerClientHeight: 200,
    turnQueryBehavior({ count, allTurns }) {
      if (count === 0) return allTurns.slice(0, 60);
      if (count === 4) {
        return allTurns.slice(0, 59).concat(allTurns[60]);
      }
      return allTurns.slice(0, 2);
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.finalWindow.mountedCount, 60);
  assert.equal(report.census.uniqueStableIdentityCount, 60);
  assert.equal(report.census.capacityExceeded, true);
  assert.ok(report.movement.targetValidity.censusCapacityExceeded);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'stable-identity-census-overflow'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-FINAL-CENSUS-/);
});

test('late targets first visible in a before-upward snapshot are never moved', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-BEFORE-LATE-A', 'PRIVATE-BEFORE-LATE-B'],
    lateIds: ['PRIVATE-BEFORE-LATE-B'],
    innerScrollTop: 120,
    turnQueryBehavior({ count, allTurns }) {
      if (count < 2) return [allTurns[0]];
      if (count === 2) return [allTurns[1]];
      return [allTurns[0]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(report.lateScrollTargets.length > 0);
  assert.ok(report.lateScrollTargets.some((target) => {
    return target.firstSeenPhase === 'before-upward';
  }));
  assert.equal(fixture.lateContainer.scrollCalls, 0);
  assert.equal(report.targetRegistry.lateTargetsNeverMoved, true);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'late-scroll-targets-present'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.ok(report.observations.every((observation) => {
    return !String(observation.controlledScroll.targetKey || '').startsWith('late-');
  }));
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-BEFORE-LATE-/);
});

test('late targets first visible only in finalWindow are never moved', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-FINAL-LATE-A', 'PRIVATE-FINAL-LATE-B'],
    lateIds: ['PRIVATE-FINAL-LATE-B'],
    innerScrollHeight: 100,
    innerClientHeight: 100,
    outerScrollHeight: 200,
    outerClientHeight: 200,
    turnQueryBehavior({ count, allTurns }) {
      if (count === 4) return [allTurns[1]];
      return [allTurns[0]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(report.lateScrollTargets.some((target) => {
    return target.firstSeenPhase === 'final-window';
  }));
  assert.equal(fixture.lateContainer.scrollCalls, 0);
  assert.equal(report.targetRegistry.lateTargetsNeverMoved, true);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'late-scroll-targets-present'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-FINAL-LATE-/);
});

test('pre-captured zero range that becomes positive is probed in both directions', async () => {
  let expanded = false;
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-ZERO-RANGE-A',
      'PRIVATE-ZERO-RANGE-B',
      'PRIVATE-ZERO-RANGE-C',
      'PRIVATE-ZERO-RANGE-D'
    ],
    innerScrollTop: 0,
    innerScrollHeight: 100,
    innerClientHeight: 100,
    outerScrollTop: 120,
    expandInnerOnOuterBoundary: true,
    expandedInnerScrollHeight: 300,
    onInnerRangeExpanded() { expanded = true; }
  });
  const report = await diagnostic.run(fixture.root);
  const innerTarget = report.scrollContainers.find((entry) => {
    return entry.key === 'scroll-001';
  });

  assert.equal(expanded, true);
  assert.ok(innerTarget);
  assert.equal(innerTarget.initialVerticalRange, 0);
  assert.equal(innerTarget.verticalRangeBecamePositive, true);
  assert.ok(innerTarget.rangeTopologyChangePhases.length > 0);
  assert.equal(innerTarget.directionState.upward.positiveRangeProbed, true);
  assert.equal(innerTarget.directionState.downward.positiveRangeProbed, true);
  assert.ok(report.movement.targetValidity.rangeTopologyChangedTargetKeys.includes(
    'scroll-001'
  ));
  assert.equal(
    report.movement.targetValidity.rangeTopologyChangeUnprobedTargetKeys.upward.length,
    0
  );
  assert.equal(
    report.movement.targetValidity.rangeTopologyChangeUnprobedTargetKeys.downward.length,
    0
  );
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-ZERO-RANGE-/);
});

test('ancestor discovery cap is explicit when the real outer scroller is beyond it', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-DEEP-CAP-A', 'PRIVATE-DEEP-CAP-B'],
    ancestorLayerCount: 25,
    innerScrollTop: 120,
    outerScrollTop: 200,
    outerScrollHeight: 900,
    outerClientHeight: 200
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.targetRegistry.discoveryTruncated, true);
  assert.equal(report.targetRegistry.ancestorCapReached, true);
  assert.ok(report.targetRegistry.discoveryTruncationPhases.length > 0);
  assert.ok(report.movement.targetValidity.reasons.includes(
    'ancestor-cap-reached'
  ));
  assert.equal(report.movement.assessmentGate.valid, false);
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.equal(fixture.outer.scrollCalls, 0);
  assert.equal(report.scrollContainers.some((entry) => {
    return entry.descriptor &&
      entry.descriptor.scrollHeight === fixture.outer.scrollHeight &&
      entry.descriptor.clientHeight === fixture.outer.clientHeight;
  }), false);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-DEEP-CAP-/);
});

test('final drift from the trusted initial window gates even when it matches the last traversal window', async () => {
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-FINAL-BASELINE-A',
      'PRIVATE-FINAL-BASELINE-B',
      'PRIVATE-FINAL-BASELINE-C'
    ],
    innerScrollTop: 120,
    turnQueryBehavior({ count, allTurns }) {
      return count <= 1
        ? allTurns.slice(0, 2)
        : [allTurns[1], allTurns[2]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.finalWindow.mountedCount, 2);
  assert.equal(report.census.finalWindowVsInitialDriftPresent, true);
  assert.equal(report.census.finalWindowVsPreviousDriftPresent, false);
  assert.ok(report.census.finalWindowVsInitialDriftReasons.includes(
    'membership-drift'
  ));
  assert.ok(report.movement.targetValidity.finalWindowVsInitialDriftPresent);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'final-window-drift-vs-initial'
  ));
  assert.ok(report.movement.assessmentGate.reasons.includes('final-window-drift'));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-FINAL-BASELINE-/);
});

test('requested scroll positions must be reached exactly or traversal fails closed', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-POSITION-MISMATCH-A', 'PRIVATE-POSITION-MISMATCH-B'],
    innerScrollTop: 200
  });
  let writeCount = 0;
  const originalScrollTo = fixture.inner.scrollTo;
  fixture.inner.scrollTo = (position, top) => {
    writeCount++;
    if (writeCount === 1) {
      fixture.inner.scrollCalls++;
      fixture.inner.scrollTop = 100;
      if (typeof fixture.inner.onScroll === 'function') fixture.inner.onScroll();
      return;
    }
    return originalScrollTo(position, top);
  };

  const report = await diagnostic.run(fixture.root);

  assert.equal(report.movement.writeHazard.reason, 'scroll-write-position-mismatch');
  assert.equal(report.movement.writeHazard.requestedTop, 120);
  assert.equal(report.movement.writeHazard.actualTop, 100);
  assert.equal(report.movement.writeHazard.positionMismatch, true);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'scroll-write-position-mismatch'
  ));
  assert.equal(report.movement.bothDirectionsExhausted, false);
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-POSITION-MISMATCH-/);
});

test('non-turn selector results are sampled with bounded collection access', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-HUGE-SELECTOR-RESULT']
  });
  const originalQuerySelectorAll = fixture.doc.querySelectorAll.bind(fixture.doc);
  let maxIndexRead = -1;
  let hugeQueryCount = 0;
  fixture.doc.querySelectorAll = (selector) => {
    if (selector === diagnostic.TURN_SELECTOR) {
      return originalQuerySelectorAll(selector);
    }
    hugeQueryCount++;
    const boundedCollection = { length: 1000000 };
    for (let index = 0; index < diagnostic.LIMITS.maxSelectorMatches; index++) {
      Object.defineProperty(boundedCollection, index, {
        configurable: true,
        get() {
          maxIndexRead = Math.max(maxIndexRead, index);
          return fixture.allTurns[0];
        }
      });
    }
    Object.defineProperty(boundedCollection, diagnostic.LIMITS.maxSelectorMatches, {
      configurable: true,
      get() {
        throw new Error('unbounded selector materialization');
      }
    });
    return boundedCollection;
  };

  const report = await diagnostic.run(fixture.root);

  assert.ok(hugeQueryCount > 0);
  assert.ok(maxIndexRead < diagnostic.LIMITS.maxSelectorMatches);
  assert.equal(report.initial.mountedCount, 1);
  assert.ok(report.census.mountedSelectorUncertaintyPresent);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'mounted-row-selector-indeterminate'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-HUGE-SELECTOR-RESULT/);
});

test('initial target registry growth is capped across distinct ancestor chains', async () => {
  const initialIds = Array.from(
    { length: diagnostic.LIMITS.maxScrollTargets },
    (_, index) => 'PRIVATE-TARGET-CAP-' + String(index)
  );
  const fixture = makeFixture({
    initialIds,
    innerScrollHeight: 100,
    innerClientHeight: 100,
    outerScrollHeight: 200,
    outerClientHeight: 200
  });
  const distinctTargets = [];
  fixture.allTurns.forEach((turn) => {
    const target = makeNode({
      tagName: 'ASIDE',
      parentElement: fixture.outer,
      style: { overflowY: 'auto' },
      scrollTop: 0,
      scrollLeft: 0,
      scrollHeight: 100,
      clientHeight: 100,
      scrollWidth: 100,
      clientWidth: 100
    });
    attach(fixture.outer, target);
    turn.parentElement = target;
    distinctTargets.push(target);
  });

  const report = await diagnostic.run(fixture.root);

  assert.equal(distinctTargets.length, diagnostic.LIMITS.maxScrollTargets);
  assert.equal(report.targetRegistry.targetRegistryCapReached, true);
  assert.equal(report.targetRegistry.discoveryTruncated, true);
  assert.ok(report.movement.targetValidity.reasons.includes(
    'target-registry-cap-reached'
  ));
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'target-registry-cap-reached'
  ));
  assert.equal(report.movement.assessmentGate.valid, false);
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.ok(
    report.targetRegistry.movableTargetCount <= diagnostic.LIMITS.maxScrollTargets
  );
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-TARGET-CAP-/);
});

test('any vertical range change gates an otherwise no-change assessment', async () => {
  let expanded = false;
  const fixture = makeFixture({
    initialIds: ['PRIVATE-RANGE-NO-CHANGE-A', 'PRIVATE-RANGE-NO-CHANGE-B'],
    innerScrollTop: 120,
    innerScrollHeight: 220,
    innerClientHeight: 100,
    outerScrollTop: 120,
    outerScrollHeight: 500,
    outerClientHeight: 200,
    expandInnerOnOuterBoundary: true,
    expandedInnerScrollHeight: 360,
    onInnerRangeExpanded() { expanded = true; },
    dynamic(_top, turns) {
      return [turns[0], turns[1]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(expanded, true);
  assert.ok(report.movement.upward.rawExhausted);
  assert.ok(report.movement.downward.rawExhausted);
  assert.equal(report.movement.mountedWindowChanged, false);
  assert.ok(report.movement.targetValidity.verticalRangeChangedDuringRunTargetKeys.length > 0);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'vertical-range-changed-during-run'
  ));
  assert.equal(report.movement.assessmentGate.valid, false);
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-RANGE-NO-CHANGE-/);
});

test('identity-less mounted rows are counted by phase and gate movement assessment', async () => {
  let identitylessVisible = false;
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-IDENTITYLESS-NEWER-A',
      'PRIVATE-IDENTITYLESS-NEWER-B',
      'PRIVATE-IDENTITYLESS-OLDER-A',
      'PRIVATE-IDENTITYLESS-OLDER-B'
    ],
    innerScrollTop: 120,
    dynamic(top, turns) {
      if (top < 120) identitylessVisible = true;
      if (identitylessVisible) {
        turns[2].attrs['data-testid'] = null;
        turns[2].attrs['data-message-id'] = null;
        return [turns[1], turns[2]];
      }
      return [turns[0], turns[1]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(report.movement.mountedWindowChanged);
  assert.ok(report.census.indeterminateMountedRowsPresent);
  assert.ok(report.census.identitylessMountedRowsPresent);
  assert.ok(report.census.indeterminateMountedRowCount > 0);
  assert.ok(report.census.identitylessMountedRowCount > 0);
  assert.ok(report.census.indeterminateMountedRowPhases.includes('after-upward'));
  assert.ok(report.census.indeterminateMountedRowPhases.includes('before-downward'));
  assert.ok(report.census.indeterminateMountedRowPhases.includes('final-window'));
  assert.ok(report.census.identitylessMountedRowPhases.includes('after-upward'));
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'mounted-row-identity-indeterminate'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-IDENTITYLESS-/);
});

test('connected data-message-id changes remain indeterminate and are not replacements', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-MESSAGE-CHANGE-A', 'PRIVATE-MESSAGE-CHANGE-B'],
    innerScrollTop: 120,
    dynamic(top, turns) {
      if (top < 120) {
        turns[0].attrs['data-message-id'] = 'PRIVATE-MESSAGE-CHANGE-NEW-ID';
      }
      return [turns[0], turns[1]];
    }
  });
  const report = await diagnostic.run(fixture.root);
  const changedObservation = report.observations.find((observation) => {
    return observation.freshQuery.after.matchCount === 0;
  });

  assert.ok(changedObservation);
  assert.equal(changedObservation.isConnected.after, true);
  assert.equal(changedObservation.status.indeterminate, true);
  assert.equal(changedObservation.status.replaced, false);
  assert.ok(report.summary.indeterminate.count > 0);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'selector-indeterminacy-present'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-MESSAGE-CHANGE-/);
});

test('duplicate stable attributes receive unique public labels and gate assessment', async () => {
  const fixture = makeFixture({
    duplicateStableAttributes: true,
    innerScrollTop: 120
  });
  const report = await diagnostic.run(fixture.root);

  const initialLabels = report.initial.turns.map((turn) => turn.id);
  assert.equal(new Set(initialLabels).size, initialLabels.length);
  assert.ok(report.windows.every((window) => {
    return new Set(window.mountedIds).size === window.mountedIds.length;
  }));
  assert.equal(report.census.stableIdentityCollisionPresent, true);
  assert.ok(report.census.stableIdentityCollisionCount > 0);
  assert.ok(report.census.stableIdentityCollisionPhases.includes('initial-probe'));
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'stable-identity-collision-present'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-DUPLICATE-(?:TESTID|MESSAGE-ID)/);
});

test('identity rekeying in a mounted middle row gates assessment', async () => {
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-MIDDLE-REKEY-A',
      'PRIVATE-MIDDLE-REKEY-B',
      'PRIVATE-MIDDLE-REKEY-C',
      'PRIVATE-MIDDLE-REKEY-D'
    ],
    innerScrollTop: 120,
    dynamic(top, turns) {
      if (top < 120) {
        turns[1].attrs['data-message-id'] = 'PRIVATE-MIDDLE-REKEY-NEW-ID';
      }
      return turns;
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.census.identityRekeyedPresent, true);
  assert.ok(report.census.identityRekeyedPhases.includes('after-upward'));
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'identity-rekeyed-during-run'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-MIDDLE-REKEY-/);
});

test('long-prefix identities remain distinct and rekeying is detected', async () => {
  const prefix = 'PRIVATE-LONG-PREFIX-' + 'x'.repeat(600);
  const firstId = prefix + '-A';
  const secondId = prefix + '-B';
  const fixture = makeFixture({
    initialIds: [firstId, 'PRIVATE-LONG-PREFIX-MIDDLE'],
    innerScrollTop: 120,
    dynamic(top, turns) {
      if (top < 120) {
        turns[1].attrs['data-message-id'] = 'message-' + secondId;
      }
      return turns;
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.census.identityRekeyedPresent, true);
  assert.ok(report.census.mountedSelectorUncertaintyPresent);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'identity-rekeyed-during-run'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-LONG-PREFIX-/);
});

test('final mounted drift after restoration gates assessment', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-FINAL-DRIFT-A', 'PRIVATE-FINAL-DRIFT-B'],
    innerScrollTop: 120,
    turnQueryBehavior({ count, turns }) {
      return count >= 20 ? [turns[1]] : turns;
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.finalWindow.mountedCount, 1);
  assert.equal(report.census.finalWindowDriftPresent, true);
  assert.ok(report.movement.assessmentGate.reasons.includes('final-window-drift'));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-FINAL-DRIFT-/);
});

test('same-identity middle-row replacement is reference-only drift', async () => {
  let replacement = null;
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-REFERENCE-REPLACE-A',
      'PRIVATE-REFERENCE-REPLACE-B',
      'PRIVATE-REFERENCE-REPLACE-C'
    ],
    innerScrollTop: 120,
    dynamic(top, turns) {
      if (top < 120 && replacement) {
        return [turns[0], replacement, turns[2]];
      }
      return turns;
    }
  });
  replacement = makeNode({
    tagName: 'SECTION',
    parentElement: fixture.inner,
    attrs: { ...fixture.allTurns[1].attrs },
    textContent: fixture.allTurns[1].textContent
  });
  attach(fixture.inner, replacement);

  const report = await diagnostic.run(fixture.root);

  assert.equal(report.census.referenceOnlyDriftPresent, true);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'same-identity-reference-drift'
  ));
  assert.equal(report.movement.substantiveMountedWindowChanged, false);
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-REFERENCE-REPLACE-/);
});

test('scroll write errors and no-op writes halt traversal', async () => {
  for (const mode of ['noop', 'throw']) {
    const fixture = makeFixture({
      initialIds: ['PRIVATE-WRITE-HAZARD-A', 'PRIVATE-WRITE-HAZARD-B'],
      innerScrollTop: 120
    });
    let storedTop = fixture.inner.scrollTop;
    Object.defineProperty(fixture.inner, 'scrollTop', {
      configurable: true,
      get() { return storedTop; },
      set(value) {
        if (mode === 'throw') throw new Error('forced scroll setter failure');
        storedTop = storedTop;
      }
    });
    fixture.inner.scrollTo = () => {
      fixture.inner.scrollCalls++;
      if (mode === 'throw') throw new Error('forced scroll write failure');
    };

    const report = await diagnostic.run(fixture.root);

    assert.ok(report.movement.writeHazard);
    assert.ok(report.movement.assessmentGate.reasons.includes(
      'scroll-write-hazard'
    ));
    assert.equal(report.movement.bothDirectionsExhausted, false);
    assert.equal(report.movement.assessment, 'inconclusive');
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE-WRITE-HAZARD-/);
  }
});

test('public text lengths and oversized mounted lists stay bounded', async () => {
  const textFixture = makeFixture({ initialIds: ['PRIVATE-MILLION-TEXT'] });
  textFixture.allTurns[0].textContent = 'x'.repeat(1000000);
  const textReport = await diagnostic.run(textFixture.root);
  const textTurn = textReport.initial.turns[0];

  assert.equal(textTurn.textLength, diagnostic.LIMITS.maxPublicTextLength);
  assert.equal(textTurn.textLengthTruncated, true);

  const listFixture = makeFixture({ initialIds: ['PRIVATE-BOUNDED-LIST-A', 'PRIVATE-BOUNDED-LIST-B'] });
  const originalQuerySelectorAll = listFixture.doc.querySelectorAll.bind(listFixture.doc);
  let largestTurnIndexRead = -1;
  listFixture.doc.querySelectorAll = (selector) => {
    if (selector !== diagnostic.TURN_SELECTOR) {
      return originalQuerySelectorAll(selector);
    }
    const sampled = originalQuerySelectorAll(selector);
    const oversized = { length: 1000000 };
    sampled.forEach((node, index) => {
      oversized[index] = node;
    });
    return new Proxy(oversized, {
      get(target, property, receiver) {
        if (/^\d+$/.test(String(property))) {
          largestTurnIndexRead = Math.max(largestTurnIndexRead, Number(property));
        }
        return Reflect.get(target, property, receiver);
      }
    });
  };
  const listReport = await diagnostic.run(listFixture.root);

  assert.equal(listReport.initial.mountedCount, 1000000);
  assert.equal(listReport.initial.truncated, true);
  assert.ok(listReport.initial.sampledCount <= diagnostic.LIMITS.maxTurns);
  assert.ok(largestTurnIndexRead < diagnostic.LIMITS.maxTurns);
  assert.doesNotMatch(JSON.stringify(listReport), /PRIVATE-BOUNDED-LIST-/);
});

test('order-only mounted drift is not positive virtualization evidence', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-ORDER-DRIFT-A', 'PRIVATE-ORDER-DRIFT-B'],
    innerScrollTop: 120,
    dynamic(top, turns) {
      return top < 120
        ? [turns[1], turns[0]]
        : [turns[0], turns[1]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(report.movement.mountedWindowChanged);
  assert.equal(report.movement.substantiveMountedWindowChanged, false);
  assert.equal(report.movement.orderDrift, true);
  assert.ok(report.census.orderDriftPresent);
  assert.ok(report.census.orderDriftPhases.includes('after-upward'));
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'mounted-window-order-drift'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.notEqual(report.movement.assessment, 'mounted-window-change-observed');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-ORDER-DRIFT-/);
});

test('connected identity rekeying is indeterminate even when the old selector moves', async () => {
  const fixture = makeFixture({
    initialIds: ['PRIVATE-REKEY-A', 'PRIVATE-REKEY-B'],
    innerScrollTop: 120,
    dynamic(top, turns) {
      if (top < 120) {
        turns[0].attrs['data-message-id'] = 'PRIVATE-REKEY-NEW-ID';
        turns[1].attrs['data-message-id'] = 'message-PRIVATE-REKEY-A';
      }
      return [turns[0], turns[1]];
    }
  });
  const report = await diagnostic.run(fixture.root);
  const rekeyedObservation = report.observations.find((observation) => {
    return observation.status.identityRekeyed;
  });

  assert.ok(rekeyedObservation);
  assert.equal(rekeyedObservation.isConnected.after, true);
  assert.equal(rekeyedObservation.status.indeterminate, true);
  assert.equal(rekeyedObservation.status.replaced, false);
  assert.equal(rekeyedObservation.status.indeterminateReason, 'identity-rekeyed');
  assert.ok(report.census.identityRekeyedPresent);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'identity-rekeyed-during-run'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-REKEY-/);
});

test('newly mounted ambiguous selector rows are counted even when not the probe edge', async () => {
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-MOUNTED-SELECTOR-A',
      'PRIVATE-MOUNTED-SELECTOR-B',
      'PRIVATE-MOUNTED-SELECTOR-C',
      'PRIVATE-MOUNTED-SELECTOR-D'
    ],
    innerScrollTop: 120,
    dynamic(top, turns) {
      if (top < 120) {
        turns[2].attrs['data-testid'] = 'PRIVATE-MOUNTED-SELECTOR-SHARED-TESTID';
        turns[2].attrs['data-message-id'] = 'PRIVATE-MOUNTED-SELECTOR-SHARED-MESSAGE';
        turns[3].attrs['data-testid'] = 'PRIVATE-MOUNTED-SELECTOR-SHARED-TESTID';
        turns[3].attrs['data-message-id'] = 'PRIVATE-MOUNTED-SELECTOR-SHARED-MESSAGE';
        return [turns[0], turns[2], turns[3]];
      }
      return [turns[0], turns[1]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.ok(report.census.mountedSelectorUncertaintyPresent);
  assert.ok(report.census.mountedSelectorUncertaintyCount > 0);
  assert.ok(report.census.mountedSelectorUncertaintyPhases.includes('after-upward'));
  assert.ok(report.census.selectorIndeterminateMountedRowPhases.includes('after-upward'));
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'mounted-row-selector-indeterminate'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-MOUNTED-SELECTOR-/);
});

test('healthy discovery-to-initial drift gates a confident no-change conclusion', async () => {
  const fixture = makeFixture({
    initialIds: [
      'PRIVATE-DISCOVERY-DRIFT-A',
      'PRIVATE-DISCOVERY-DRIFT-B',
      'PRIVATE-DISCOVERY-DRIFT-C',
      'PRIVATE-DISCOVERY-DRIFT-D'
    ],
    innerScrollTop: 120,
    turnQueryBehavior({ count, allTurns }) {
      if (count === 0) return [allTurns[0], allTurns[1]];
      if (count === 1) return [allTurns[2], allTurns[3]];
      return [allTurns[0], allTurns[1]];
    }
  });
  const report = await diagnostic.run(fixture.root);

  assert.equal(report.initialDiscovery.mountedCount, 2);
  assert.equal(report.initial.mountedCount, 2);
  assert.equal(report.targetRegistry.initialDiscoveryWindowDrift, true);
  assert.ok(report.targetRegistry.initialDiscoveryWindowDriftReasons.includes(
    'membership-drift'
  ));
  assert.ok(report.movement.targetValidity.initialDiscoveryWindowDrift);
  assert.ok(report.movement.assessmentGate.reasons.includes(
    'initial-discovery-window-drift'
  ));
  assert.equal(report.movement.assessment, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE-DISCOVERY-DRIFT-/);
});
