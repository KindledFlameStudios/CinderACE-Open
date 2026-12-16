// Fixed Perplexity-only page-world scroll-reset guard. The function passed to
// chrome.scripting.executeScript is intentionally self-contained: Chrome
// serializes it into the MAIN world, where Perplexity's own assignments run.
function cinderACEPerplexityMainScrollGuard(action, captureId, markerAttribute, frozenHref, expiresAt) {
  const prefix = '__cinderacePerplexityScrollGuardV1';
  const registryKey = Symbol.for(prefix);
  const markerName = 'data-cinderace-scroll-guard';
  const maxTtlMs = 90000;
  const validId = typeof captureId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(captureId);
  if (!validId || markerAttribute !== markerName) return { ok: false, status: 'invalid-request', suppressedWrites: 0 };

  let registry = globalThis[registryKey];
  if (registry === undefined) {
    try {
      registry = new Map();
      Object.defineProperty(globalThis, registryKey, { value: registry, configurable: false });
    } catch {
      return { ok: false, status: 'registry-unavailable', suppressedWrites: 0 };
    }
  }
  if (!(registry instanceof Map)) return { ok: false, status: 'registry-unavailable', suppressedWrites: 0 };

  const now = Date.now();
  for (const [id, stale] of registry) {
    if (stale.expiresAt <= now && stale.status !== 'armed') registry.delete(id);
  }
  const stateFor = registry.get(captureId);
  const result = (ok, status, suppressedWrites = stateFor?.suppressedWrites || 0) => ({
    ok, status, suppressedWrites
  });
  const rememberTerminal = (status, expiry, suppressedWrites = stateFor?.suppressedWrites || 0) => {
    const terminalNow = Date.now();
    const terminalUntil = Math.max(terminalNow + 1000,
      Math.min(Number(expiry) || terminalNow + maxTtlMs, terminalNow + maxTtlMs));
    registry.set(captureId, { status, expiresAt: terminalUntil, suppressedWrites });
  };
  const nativeDimension = (node, name) => {
    for (let proto = Object.getPrototypeOf(node); proto; proto = Object.getPrototypeOf(proto)) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (descriptor?.get) return descriptor.get;
    }
    return null;
  };
  const nativeScrollTop = node => {
    for (let proto = Object.getPrototypeOf(node); proto; proto = Object.getPrototypeOf(proto)) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'scrollTop');
      if (descriptor) return descriptor;
    }
    return null;
  };
  const descriptorInChain = (object, name) => {
    for (let owner = object; owner; owner = Object.getPrototypeOf(owner)) {
      const descriptor = Object.getOwnPropertyDescriptor(owner, name);
      if (descriptor) return { owner, descriptor };
    }
    return null;
  };
  const sameDescriptor = (left, right) => !!left && !!right &&
    left.configurable === right.configurable && left.enumerable === right.enumerable &&
    left.writable === right.writable && left.value === right.value &&
    left.get === right.get && left.set === right.set;
  const restore = (state, terminalStatus = 'released') => {
    if (state.timer !== null) {
      try { clearTimeout(state.timer); } catch { /* timer may already have fired */ }
      state.timer = null;
    }
    if (state.watchdog !== null) {
      try { clearTimeout(state.watchdog); } catch { /* watchdog may already have fired */ }
      state.watchdog = null;
    }
    const current = Object.getOwnPropertyDescriptor(state.target, 'scrollTop');
    let descriptorRestored = current?.get === state.getter && current?.set === state.setter;
    if (descriptorRestored) {
      try {
        if (state.originalOwn) Object.defineProperty(state.target, 'scrollTop', state.originalOwn);
        else if (!delete state.target.scrollTop) descriptorRestored = false;
      } catch { descriptorRestored = false; }
      descriptorRestored = descriptorRestored &&
        (state.originalOwn
          ? Object.getOwnPropertyDescriptor(state.target, 'scrollTop')?.get === state.originalOwn.get &&
            Object.getOwnPropertyDescriptor(state.target, 'scrollTop')?.set === state.originalOwn.set
          : Object.getOwnPropertyDescriptor(state.target, 'scrollTop') === undefined);
    }
    try { if (state.target.getAttribute(markerName) === captureId) state.target.removeAttribute(markerName); } catch { /* detached target */ }
    let hooksRestored = true;
    if (state.teardown) {
      try { hooksRestored = state.teardown() !== false; }
      catch { hooksRestored = false; }
    }
    const cleanupVerified = descriptorRestored && hooksRestored;
    state.status = cleanupVerified ? terminalStatus : 'descriptor-conflict';
    rememberTerminal(state.status, state.expiresAt, state.suppressedWrites);
    return result(cleanupVerified, state.status, state.suppressedWrites);
  };

  if (action === 'release') {
    if (stateFor?.status === 'armed') return restore(stateFor);
    if (['released', 'route-changed', 'user-input', 'marker-lost', 'target-lost'].includes(stateFor?.status)) {
      return result(true, stateFor.status, stateFor.suppressedWrites);
    }
    if (stateFor?.status === 'install-failed') return result(false, 'install-failed', stateFor.suppressedWrites);
    if (stateFor?.status === 'expired') return result(true, 'expired', stateFor.suppressedWrites);
    if (stateFor?.status === 'descriptor-conflict') return result(false, 'descriptor-conflict', stateFor.suppressedWrites);
    rememberTerminal('released', expiresAt, 0);
    return result(true, 'released-before-arm', 0);
  }

  if (action === 'arm') {
    if (stateFor) return result(stateFor.status === 'armed', stateFor.status, stateFor.suppressedWrites);
    const deadline = Number(expiresAt);
    if (typeof frozenHref !== 'string' || location.href !== frozenHref || location.origin !== 'https://www.perplexity.ai' ||
        window.top !== window || !Number.isFinite(deadline) || deadline <= now || deadline > now + maxTtlMs) {
      return result(false, 'source-or-deadline-mismatch', 0);
    }
    if (registry.size >= 32) return result(false, 'registry-full', 0);
    const matches = document.querySelectorAll(`[${markerName}="${captureId}"]`);
    if (matches.length !== 1) return result(false, 'target-mismatch', 0);
    const target = matches[0];
    if (!target?.isConnected || !target.classList?.contains('scrollable-container') ||
        !target.querySelector?.('[data-workflow-entry], [data-workflow-items]')) {
      return result(false, 'target-mismatch', 0);
    }
    if (Object.getOwnPropertyDescriptor(target, 'scrollTop')) return result(false, 'target-descriptor-present', 0);
    const native = nativeScrollTop(target);
    if (!native?.get || !native?.set) return result(false, 'native-descriptor-unavailable', 0);
    const nativeHeight = nativeDimension(target, 'scrollHeight');
    const nativeClientHeight = nativeDimension(target, 'clientHeight');
    if (!nativeHeight || !nativeClientHeight) return result(false, 'native-geometry-unavailable', 0);
    const state = {
      target, originalOwn: undefined, native, getter: null, setter: null,
      nativeHeight, nativeClientHeight, frozenHref,
      status: 'armed', expiresAt: deadline, timer: null, watchdog: null,
      suppressedWrites: 0, teardown: null, historyPatches: []
    };
    state.getter = function () { return Reflect.apply(native.get, this, []); };
    state.setter = function (value) {
      if (this === target && state.status === 'armed') {
        if (Date.now() >= state.expiresAt) restore(state, 'expired');
        else if (location.href !== frozenHref) restore(state, 'route-changed');
        else if (!target.isConnected) restore(state, 'target-lost');
        else if (target.getAttribute(markerName) !== captureId) restore(state, 'marker-lost');
        else if (typeof value === 'number' && Number.isFinite(value)) {
          const height = Number(Reflect.apply(nativeHeight, target, []));
          const viewport = Number(Reflect.apply(nativeClientHeight, target, []));
          const currentTop = Number(Reflect.apply(native.get, target, []));
          const maxTop = Math.max(0, height - viewport);
          if (Number.isFinite(height) && Number.isFinite(viewport) && Number.isFinite(currentTop) &&
              value === height && value > maxTop + 2 && currentTop < maxTop - 2) {
            state.suppressedWrites++;
            return;
          }
        }
      }
      return Reflect.apply(native.set, this, [value]);
    };
    const restoreHistoryPatches = () => {
      let restored = true;
      for (const patch of state.historyPatches) {
        try {
          const current = Object.getOwnPropertyDescriptor(patch.history, patch.name);
          if (current?.value !== patch.wrapper) continue;
          if (patch.originalOwn) Object.defineProperty(patch.history, patch.name, patch.originalOwn);
          else if (!delete patch.history[patch.name]) restored = false;
          const after = Object.getOwnPropertyDescriptor(patch.history, patch.name);
          if (patch.originalOwn ? !sameDescriptor(after, patch.originalOwn) : after !== undefined) restored = false;
        } catch { restored = false; }
      }
      state.historyPatches.length = 0;
      return restored;
    };
    const revokeIfStale = () => {
      if (state.status !== 'armed' || registry.get(captureId) !== state) return true;
      if (Date.now() >= state.expiresAt) { restore(state, 'expired'); return true; }
      if (location.href !== state.frozenHref) { restore(state, 'route-changed'); return true; }
      if (!target.isConnected) { restore(state, 'target-lost'); return true; }
      if (target.getAttribute(markerName) !== captureId) { restore(state, 'marker-lost'); return true; }
      const current = Object.getOwnPropertyDescriptor(target, 'scrollTop');
      if (current?.get !== state.getter || current?.set !== state.setter) { restore(state, 'descriptor-conflict'); return true; }
      return false;
    };
    try {
      Object.defineProperty(target, 'scrollTop', {
        configurable: true, enumerable: native.enumerable,
        get: state.getter, set: state.setter
      });
      registry.set(captureId, state);
      const inputTypes = ['wheel', 'pointerdown', 'keydown', 'touchstart'];
      const onInput = event => { if (event?.isTrusted && registry.get(captureId) === state && state.status === 'armed') restore(state, 'user-input'); };
      const onRoute = () => { if (location.href !== frozenHref && registry.get(captureId) === state && state.status === 'armed') restore(state, 'route-changed'); };
      const onPostCommitRoute = () => { if (registry.get(captureId) === state && state.status === 'armed') restore(state, 'route-changed'); };
      const navigation = window.navigation;
      const history = window.history;
      state.teardown = () => {
        for (const type of inputTypes) window.removeEventListener(type, onInput, true);
        window.removeEventListener('popstate', onRoute, true);
        window.removeEventListener('hashchange', onRoute, true);
        navigation?.removeEventListener?.('currententrychange', onRoute);
        return restoreHistoryPatches();
      };
      for (const type of inputTypes) window.addEventListener(type, onInput, { capture: true, passive: true });
      window.addEventListener('popstate', onRoute, true);
      window.addEventListener('hashchange', onRoute, true);
      navigation?.addEventListener?.('currententrychange', onRoute);
      if (history) {
        for (const name of ['pushState', 'replaceState']) {
          const originalOwn = Object.getOwnPropertyDescriptor(history, name);
          const selected = descriptorInChain(history, name);
          const descriptor = selected?.descriptor;
          // Never read through an accessor or shadow a read-only method: both
          // would change page semantics even if the guard later cleaned up.
          if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value') ||
              descriptor.writable !== true || typeof descriptor.value !== 'function') continue;
          if (originalOwn && !Object.prototype.hasOwnProperty.call(originalOwn, 'value')) continue;
          if (originalOwn && originalOwn.writable !== true) continue;
          const original = descriptor.value;
          const wrapper = function (...args) {
            const result = Reflect.apply(original, this, args);
            if (location.href !== state.frozenHref) onPostCommitRoute();
            return result;
          };
          try {
            const installed = originalOwn
              ? { ...originalOwn, value: wrapper }
              : { configurable: true, enumerable: descriptor.enumerable, writable: descriptor.writable, value: wrapper };
            Object.defineProperty(history, name, installed);
            state.historyPatches.push({ history, name, wrapper, originalOwn });
          } catch { /* watchdog remains the independent fallback */ }
        }
      }
      state.timer = setTimeout(() => {
        if (registry.get(captureId) === state && state.status === 'armed') {
          restore(state, 'expired');
        }
      }, Math.max(0, deadline - Date.now()));
      const watchdog = () => {
        if (revokeIfStale()) return;
        state.watchdog = setTimeout(watchdog, Math.max(1, Math.min(50, state.expiresAt - Date.now())));
      };
      state.watchdog = setTimeout(watchdog, Math.max(1, Math.min(50, deadline - Date.now())));
    } catch {
      try { state.teardown?.(); } catch { /* fail closed */ }
      try { if (Object.getOwnPropertyDescriptor(target, 'scrollTop')?.set === state.setter) delete target.scrollTop; } catch { /* fail closed */ }
      if (target.getAttribute(markerName) === captureId) target.removeAttribute(markerName);
      state.status = 'install-failed';
      rememberTerminal(state.status, deadline, 0);
      return result(false, 'install-failed', 0);
    }
    return result(true, 'armed', 0);
  }

  if (action === 'check') {
    if (stateFor?.status !== 'armed') return result(false, stateFor?.status || 'not-armed', stateFor?.suppressedWrites || 0);
    const current = Object.getOwnPropertyDescriptor(stateFor.target, 'scrollTop');
    if (Date.now() >= stateFor.expiresAt || location.href !== stateFor.frozenHref || !stateFor.target.isConnected ||
        current?.get !== stateFor.getter || current?.set !== stateFor.setter ||
        stateFor.target.getAttribute(markerName) !== captureId) {
      const reason = Date.now() >= stateFor.expiresAt ? 'expired'
        : location.href !== stateFor.frozenHref ? 'route-changed'
          : !stateFor.target.isConnected ? 'target-lost'
            : stateFor.target.getAttribute(markerName) !== captureId ? 'marker-lost' : 'descriptor-conflict';
      const cleanup = restore(stateFor, reason);
      return result(false, cleanup.status === 'released' ? 'guard-lost' : cleanup.status, stateFor.suppressedWrites);
    }
    return result(true, 'armed', stateFor.suppressedWrites);
  }
  return result(false, 'invalid-action', 0);
}

async function handleCinderACEPerplexityGuardMessage(message, sender, chromeApi = chrome) {
  const unavailable = status => ({ success: false, status, suppressedWrites: 0 });
  const action = message?.action;
  const captureId = message?.captureId;
  const frozenHref = message?.frozenHref;
  const markerAttribute = message?.markerAttribute;
  const expiresAt = message?.expiresAt;
  if (!['arm', 'check', 'release'].includes(action) ||
      typeof captureId !== 'string' ||
      typeof frozenHref !== 'string' ||
      !/^https:\/\/www\.perplexity\.ai\//.test(frozenHref) ||
      !sender || sender.id !== chromeApi.runtime.id || !sender.tab ||
      sender.frameId !== 0 || typeof sender.documentId !== 'string' ||
      typeof sender.url !== 'string') return unavailable('sender-invalid');
  let senderOrigin;
  try { senderOrigin = new URL(sender.url).origin; } catch { return unavailable('sender-invalid'); }
  if (senderOrigin !== 'https://www.perplexity.ai') return unavailable('sender-invalid');
  if (markerAttribute !== 'data-cinderace-scroll-guard' || !Number.isFinite(Number(expiresAt)) ||
      ((action === 'arm' || action === 'check') && sender.url !== frozenHref)) return unavailable('source-mismatch');
  if (typeof chromeApi.scripting?.executeScript !== 'function' || typeof chromeApi.tabs?.get !== 'function') {
    return unavailable('api-unavailable');
  }
  let tab;
  try { tab = await chromeApi.tabs.get(sender.tab.id); } catch { return unavailable('tab-unavailable'); }
  let tabOrigin;
  try { tabOrigin = new URL(tab?.url || '').origin; } catch { return unavailable('source-mismatch'); }
  if (!tab || tab.id !== sender.tab.id || tabOrigin !== 'https://www.perplexity.ai' ||
      ((action === 'arm' || action === 'check') && tab.url !== sender.url)) return unavailable('source-mismatch');
  try {
    const results = await chromeApi.scripting.executeScript({
      target: { tabId: sender.tab.id, documentIds: [sender.documentId] },
      world: 'MAIN',
      func: cinderACEPerplexityMainScrollGuard,
      args: [action, captureId, markerAttribute, frozenHref, expiresAt]
    });
    const result = Array.isArray(results) ? results.find(item => item.frameId === 0 && item.documentId === sender.documentId)?.result : null;
    if (!result || typeof result.status !== 'string' || !Number.isSafeInteger(result.suppressedWrites)) {
      return unavailable('execution-unverified');
    }
    return { success: result.ok === true, status: result.status, suppressedWrites: result.suppressedWrites };
  } catch {
    return unavailable('execution-unavailable');
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { cinderACEPerplexityMainScrollGuard, handleCinderACEPerplexityGuardMessage };
}
