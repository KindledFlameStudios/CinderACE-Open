'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {
  cinderACEPerplexityMainScrollGuard,
  handleCinderACEPerplexityGuardMessage
} = require('../perplexity-scroll-guard.js');

const ROUTE = 'https://www.perplexity.ai/search/fixture-route';
const MARKER = 'data-cinderace-scroll-guard';

class FixtureScroller {
  constructor(top = 700) {
    this._top = top;
    this._height = 1000;
    this._viewport = 200;
    this.attributes = new Map([[MARKER, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']]);
    this.isConnected = true;
    this.classList = { contains: name => name === 'scrollable-container' };
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  removeAttribute(name) { this.attributes.delete(name); }
  querySelector(selector) { return selector === '[data-workflow-entry], [data-workflow-items]' ? {} : null; }
}
Object.defineProperties(FixtureScroller.prototype, {
  scrollTop: {
    configurable: true, enumerable: true,
    get() { return this._top; },
    set(value) { this._top = Math.min(Math.max(0, Number(value) || 0), this.scrollHeight - this.clientHeight); }
  },
  scrollHeight: { configurable: true, get() { return this._height; } },
  clientHeight: { configurable: true, get() { return this._viewport; } }
});

function makeMainContext(target) {
  let nextTimer = 0;
  const timers = new Map();
  const listeners = new Map();
  const navigationListeners = new Map();
  const location = { origin: 'https://www.perplexity.ai', href: ROUTE };
  const window = {
    top: null,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
    navigation: {
      addEventListener(type, listener) {
        if (!navigationListeners.has(type)) navigationListeners.set(type, new Set());
        navigationListeners.get(type).add(listener);
      },
      removeEventListener(type, listener) { navigationListeners.get(type)?.delete(listener); }
    },
    history: {
      pushState(_state, _title, url) { if (url) location.href = new URL(url, location.href).href; },
      replaceState(_state, _title, url) { if (url) location.href = new URL(url, location.href).href; }
    }
  };
  window.top = window;
  const document = { querySelectorAll(selector) {
    return selector === `[${MARKER}="${target.getAttribute(MARKER)}"]` ? [target] : [];
  } };
  const context = vm.createContext({
    window, location, document,
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); }
  });
  const main = vm.runInContext(`(${cinderACEPerplexityMainScrollGuard.toString()})`, context);
  const dispatch = (type, event = {}) => {
    for (const listener of [...(listeners.get(type) || [])]) listener(event);
  };
  return { context, main, timers, listeners, navigationListeners, dispatch, location };
}

const token = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

test('MAIN guard suppresses only target scrollHeight writes while above bottom and preserves native setter semantics', () => {
  const target = new FixtureScroller();
  const other = new FixtureScroller(100);
  other.attributes.delete(MARKER);
  const runtime = makeMainContext(target);
  const expiry = Date.now() + 10000;
  assert.deepEqual(JSON.parse(JSON.stringify(runtime.main('arm', token, MARKER, ROUTE, expiry))),
    { ok: true, status: 'armed', suppressedWrites: 0 });

  target.scrollTop = target.scrollHeight;
  assert.equal(target.scrollTop, 700, 'the app bottom-follow write is blocked during an upward capture');
  target.scrollTop = '500';
  assert.equal(target.scrollTop, 500, 'unmatched string input keeps native WebIDL conversion');
  target.scrollTop = 800;
  target.scrollTop = target.scrollHeight;
  assert.equal(target.scrollTop, 800, 'a bottom-follow write passes through when already at bottom');
  target.scrollTop = 700;
  const installed = Object.getOwnPropertyDescriptor(target, 'scrollTop');
  installed.set.call(other, 300);
  assert.equal(other.scrollTop, 300, 'calls with a different receiver retain native behavior');
  other.scrollTop = other.scrollHeight;
  assert.equal(other.scrollTop, 800, 'another element is never guarded');

  const released = runtime.main('release', token, MARKER, ROUTE, expiry);
  assert.equal(released.ok, true);
  assert.equal(released.status, 'released');
  assert.equal(released.suppressedWrites, 1);
  assert.equal(Object.getOwnPropertyDescriptor(target, 'scrollTop'), undefined);
  assert.equal(target.getAttribute(MARKER), null);
  assert.equal(runtime.listeners.get('wheel')?.size, 0, 'independent input listeners are removed');
});

test('MAIN guard expires and tears down after a trusted event or SPA route change', () => {
  for (const mode of ['input', 'route']) {
    const target = new FixtureScroller();
    const runtime = makeMainContext(target);
    const expiry = Date.now() + 10000;
    assert.equal(runtime.main('arm', token, MARKER, ROUTE, expiry).status, 'armed');
    if (mode === 'input') runtime.dispatch('wheel', { isTrusted: true });
    else {
      runtime.location.href = `${ROUTE}?next`;
      runtime.dispatch('popstate');
    }
    assert.equal(Object.getOwnPropertyDescriptor(target, 'scrollTop'), undefined, `${mode} restores the exact own descriptor`);
    assert.equal(target.getAttribute(MARKER), null);
    const terminal = runtime.main('release', token, MARKER, ROUTE, expiry);
    assert.equal(terminal.ok, true);
    assert.equal(terminal.status, mode === 'input' ? 'user-input' : 'route-changed');
  }

  const target = new FixtureScroller();
  const runtime = makeMainContext(target);
  const expiry = Date.now() + 10000;
  runtime.main('arm', token, MARKER, ROUTE, expiry);
  const timer = [...runtime.timers.values()][0];
  timer.callback();
  assert.equal(Object.getOwnPropertyDescriptor(target, 'scrollTop'), undefined, 'absolute expiry restores the descriptor');
  const expired = runtime.main('release', token, MARKER, ROUTE, expiry);
  assert.equal(expired.status, 'expired');
});

test('post-commit history navigation revokes the guard and restores patched page methods', () => {
  const target = new FixtureScroller();
  const runtime = makeMainContext(target);
  const expiry = Date.now() + 10000;
  const originalPushState = runtime.context.window.history.pushState;
  assert.equal(runtime.main('arm', token, MARKER, ROUTE, expiry).status, 'armed');
  runtime.context.window.history.pushState({}, '', '/search/next');
  assert.equal(runtime.location.href, 'https://www.perplexity.ai/search/next');
  assert.equal(Object.getOwnPropertyDescriptor(target, 'scrollTop'), undefined,
    'the post-commit wrapper releases the scroll descriptor immediately after history.pushState');
  assert.equal(target.getAttribute(MARKER), null);
  assert.equal(runtime.context.window.history.pushState, originalPushState,
    'the original history method is restored after cleanup');
  assert.equal(runtime.main('release', token, MARKER, ROUTE, expiry).status, 'route-changed',
    'the route-loss cause remains sticky for reader cleanup');
});

test('history hooks skip accessors and read-only methods while preserving inherited data method flags', () => {
  const expiry = Date.now() + 10000;
  const inheritedTarget = new FixtureScroller();
  const inheritedRuntime = makeMainContext(inheritedTarget);
  const historyPrototype = {};
  const inheritedPush = function () {};
  Object.defineProperty(historyPrototype, 'pushState', {
    configurable: true, enumerable: true, writable: true, value: inheritedPush
  });
  const inheritedHistory = Object.create(historyPrototype);
  let getterCalls = 0;
  const replace = function () {};
  Object.defineProperty(inheritedHistory, 'replaceState', {
    configurable: true, enumerable: true,
    get() { getterCalls++; return replace; }
  });
  inheritedRuntime.context.window.history = inheritedHistory;
  assert.equal(inheritedRuntime.main('arm', token, MARKER, ROUTE, expiry).status, 'armed');
  const wrappedOwn = Object.getOwnPropertyDescriptor(inheritedHistory, 'pushState');
  assert.equal(typeof wrappedOwn.value, 'function');
  assert.deepEqual({ configurable: wrappedOwn.configurable, enumerable: wrappedOwn.enumerable, writable: wrappedOwn.writable },
    { configurable: true, enumerable: true, writable: true });
  assert.equal(Object.getOwnPropertyDescriptor(inheritedHistory, 'replaceState').get !== undefined, true,
    'the accessor descriptor stays in place and is not replaced with a cached data value');
  void inheritedHistory.replaceState;
  assert.equal(getterCalls, 1, 'reads continue to invoke the original getter during the lease');
  assert.equal(inheritedRuntime.main('release', token, MARKER, ROUTE, expiry).status, 'released');
  assert.equal(Object.getOwnPropertyDescriptor(inheritedHistory, 'pushState'), undefined,
    'release removes only the temporary shadow of the inherited method');
  assert.equal(Object.getOwnPropertyDescriptor(historyPrototype, 'pushState').value, inheritedPush);
  assert.equal(Object.getOwnPropertyDescriptor(inheritedHistory, 'replaceState').get !== undefined, true);

  const readonlyTarget = new FixtureScroller();
  const readonlyRuntime = makeMainContext(readonlyTarget);
  const readonlyHistory = {};
  const readonlyReplace = function () {};
  Object.defineProperty(readonlyHistory, 'replaceState', {
    configurable: false, enumerable: true, writable: false, value: readonlyReplace
  });
  readonlyRuntime.context.window.history = readonlyHistory;
  assert.equal(readonlyRuntime.main('arm', token, MARKER, ROUTE, expiry).status, 'armed');
  assert.deepEqual(Object.getOwnPropertyDescriptor(readonlyHistory, 'replaceState'), {
    configurable: false, enumerable: true, writable: false, value: readonlyReplace
  }, 'read-only data methods are left exactly intact');
  assert.equal(readonlyRuntime.main('release', token, MARKER, ROUTE, expiry).status, 'released');
});

test('RELEASE fails closed when an installed history wrapper becomes locked', () => {
  const target = new FixtureScroller();
  const runtime = makeMainContext(target);
  const expiry = Date.now() + 10000;
  assert.equal(runtime.main('arm', token, MARKER, ROUTE, expiry).status, 'armed');
  const history = runtime.context.window.history;
  const installed = Object.getOwnPropertyDescriptor(history, 'pushState');
  assert.equal(typeof installed.value, 'function');
  Object.defineProperty(history, 'pushState', { ...installed, configurable: false, writable: false });

  const release = runtime.main('release', token, MARKER, ROUTE, expiry);
  assert.equal(release.ok, false, 'the broker cannot report cleanup success while its wrapper remains installed');
  assert.equal(release.status, 'descriptor-conflict');
  assert.equal(Object.getOwnPropertyDescriptor(target, 'scrollTop'), undefined,
    'the scrollTop wrapper is still cleaned up even when the history wrapper cannot be restored');
  assert.equal(target.getAttribute(MARKER), null);
  assert.equal(runtime.main('release', token, MARKER, ROUTE, expiry).status, 'descriptor-conflict',
    'the failed terminal state remains sticky');
});

test('marker loss revokes synchronously and watchdog independently catches detached targets and descriptors', () => {
  const expiry = Date.now() + 10000;

  const markerTarget = new FixtureScroller();
  const markerRuntime = makeMainContext(markerTarget);
  markerRuntime.main('arm', token, MARKER, ROUTE, expiry);
  markerTarget.removeAttribute(MARKER);
  markerTarget.scrollTop = markerTarget.scrollHeight;
  assert.equal(markerTarget.scrollTop, 800,
    'after ownership loss the requested write forwards natively instead of remaining blocked');
  assert.equal(markerRuntime.main('release', token, MARKER, ROUTE, expiry).status, 'marker-lost');

  const detachedTarget = new FixtureScroller();
  const detachedRuntime = makeMainContext(detachedTarget);
  detachedRuntime.main('arm', token, MARKER, ROUTE, expiry);
  detachedTarget.isConnected = false;
  const detachedWatchdog = [...detachedRuntime.timers.values()].find(timer => timer.delay <= 50);
  detachedWatchdog.callback();
  assert.equal(Object.getOwnPropertyDescriptor(detachedTarget, 'scrollTop'), undefined);
  assert.equal(detachedRuntime.main('release', token, MARKER, ROUTE, expiry).status, 'target-lost');

  const descriptorTarget = new FixtureScroller();
  const descriptorRuntime = makeMainContext(descriptorTarget);
  descriptorRuntime.main('arm', token, MARKER, ROUTE, expiry);
  const replacement = function (value) { this._top = Number(value); };
  Object.defineProperty(descriptorTarget, 'scrollTop', { configurable: true, get() { return this._top; }, set: replacement });
  const descriptorWatchdog = [...descriptorRuntime.timers.values()].find(timer => timer.delay <= 50);
  descriptorWatchdog.callback();
  assert.equal(Object.getOwnPropertyDescriptor(descriptorTarget, 'scrollTop').set, replacement,
    'the watchdog preserves a descriptor installed by the page');
  assert.equal(descriptorRuntime.main('release', token, MARKER, ROUTE, expiry).status, 'descriptor-conflict');
});

test('RELEASE tombstone blocks a delayed ARM and descriptor conflicts remain failed', () => {
  const target = new FixtureScroller();
  const runtime = makeMainContext(target);
  const expiry = Date.now() + 10000;
  assert.equal(runtime.main('release', token, MARKER, ROUTE, expiry).status, 'released-before-arm');
  assert.equal(runtime.main('arm', token, MARKER, ROUTE, expiry).status, 'released');
  assert.equal(Object.getOwnPropertyDescriptor(target, 'scrollTop'), undefined);

  const otherToken = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  target.setAttribute(MARKER, otherToken);
  assert.equal(runtime.main('arm', otherToken, MARKER, ROUTE, expiry).status, 'armed');
  const conflictingSet = function (value) { this._top = Number(value); };
  Object.defineProperty(target, 'scrollTop', { configurable: true, get() { return this._top; }, set: conflictingSet });
  assert.equal(runtime.main('release', otherToken, MARKER, ROUTE, expiry).status, 'descriptor-conflict');
  const repeated = runtime.main('release', otherToken, MARKER, ROUTE, expiry);
  assert.equal(repeated.ok, false);
  assert.equal(repeated.status, 'descriptor-conflict');
  assert.equal(Object.getOwnPropertyDescriptor(target, 'scrollTop').set, conflictingSet,
    'cleanup never overwrites a descriptor installed by the page');
});

test('expiry cleanup retains its terminal proof for a grace period measured from teardown', () => {
  const target = new FixtureScroller();
  const runtime = makeMainContext(target);
  let now = Date.now();
  runtime.context.fixtureNow = now;
  vm.runInContext('Date.now = () => globalThis.fixtureNow', runtime.context);
  const expiry = now + 700;
  assert.equal(runtime.main('arm', token, MARKER, ROUTE, expiry).status, 'armed');
  const expiryTimer = [...runtime.timers.values()].find(timer => timer.delay === 700);
  now = expiry;
  runtime.context.fixtureNow = now;
  expiryTimer.callback();
  now += 800;
  runtime.context.fixtureNow = now;
  assert.equal(runtime.main('release', token, MARKER, ROUTE, expiry).status, 'expired',
    'the MAIN terminal record remains readable briefly after its lease expires');
});

test('guard broker derives tab, top frame, document, and source from native sender fields', async () => {
  const calls = [];
  const api = {
    runtime: { id: 'test-extension' },
    tabs: { async get(id) { return { id, url: ROUTE }; } },
    scripting: { async executeScript(details) {
      calls.push(details);
      return [{ frameId: 0, documentId: 'doc-1', result: { ok: true, status: details.args[0] === 'release' ? 'released' : 'armed', suppressedWrites: 0 } }];
    } }
  };
  const sender = { id: 'test-extension', tab: { id: 12 }, frameId: 0, documentId: 'doc-1', url: ROUTE };
  const base = { command: 'CINDERACE_PERPLEXITY_SCROLL_GUARD', action: 'arm', captureId: token,
    markerAttribute: MARKER, frozenHref: ROUTE, expiresAt: Date.now() + 10000 };
  const armed = await handleCinderACEPerplexityGuardMessage(base, sender, api);
  assert.equal(armed.status, 'armed');
  assert.deepEqual(calls[0].target, { tabId: 12, documentIds: ['doc-1'] });
  assert.equal(calls[0].world, 'MAIN');
  assert.equal(typeof calls[0].func, 'function', 'the broker accepts no caller-provided function');

  assert.equal((await handleCinderACEPerplexityGuardMessage({ ...base, action: 'run', code: 'alert(1)' }, sender, api)).status,
    'sender-invalid');
  assert.equal((await handleCinderACEPerplexityGuardMessage(base, { ...sender, frameId: 1 }, api)).status,
    'sender-invalid');
  assert.equal((await handleCinderACEPerplexityGuardMessage(base, { ...sender, id: 'other-extension' }, api)).status,
    'sender-invalid');
  assert.equal(calls.length, 1, 'invalid senders never execute page-world code');

  const navigatedSender = { ...sender, url: `${ROUTE}?spa=next` };
  api.tabs.get = async id => ({ id, url: navigatedSender.url });
  api.scripting.executeScript = async details => [{ frameId: 0, documentId: 'doc-1', result: { ok: true, status: 'route-changed', suppressedWrites: 1 } }];
  const released = await handleCinderACEPerplexityGuardMessage({ ...base, action: 'release' }, navigatedSender, api);
  assert.equal(released.success, true, 'same-document SPA changes retain the cleanup path');
  assert.equal(released.status, 'route-changed');
});
