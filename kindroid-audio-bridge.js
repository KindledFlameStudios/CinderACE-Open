// Fixed Kindroid V2 audio-source broker. The MAIN-world function is deliberately
// self-contained and reads only current, owned voice-note memoized props.
function cinderACEKindroidV2MainAudioSources(frozenHref, requestedIds) {
  const fail = status => ({ ok: false, status, records: [] });
  if (typeof frozenHref !== 'string' || location.href !== frozenHref || window.top !== window ||
      location.origin !== 'https://kindroid.ai' || !/^\/v2\/chat\/[^/]+\/?(?:\?.*)?$/.test(location.pathname + location.search) ||
      !Array.isArray(requestedIds) || requestedIds.length < 1 || requestedIds.length > 256) {
    return fail('source-or-request-invalid');
  }
  const ids = requestedIds.filter(id => typeof id === 'string' && /^v2-msg-[A-Za-z0-9_-]{1,200}$/.test(id));
  if (ids.length !== requestedIds.length || new Set(ids).size !== ids.length) return fail('request-invalid');
  const baseClass = (element, base) => Array.from(element?.classList || []).some(token =>
    token === base || token.startsWith(base + '__'));
  const ownData = (object, name) => {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(object, name);
      return descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value')
        ? { present: true, value: descriptor.value }
        : { present: !!descriptor, accessor: !!descriptor };
    } catch { return { present: false, error: true }; }
  };
  const structuralObject = value => !!value && typeof value === 'object';
  const plainObject = value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    try { const prototype = Object.getPrototypeOf(value); return prototype === Object.prototype || prototype === null; }
    catch { return false; }
  };
  const mainNodes = Array.from(document.querySelectorAll('[role="main"]'));
  if (mainNodes.length !== 1 || !baseClass(mainNodes[0], 'chat-shell_main')) return fail('main-mismatch');
  const main = mainNodes[0];
  const scrollers = Array.from(main.querySelectorAll('section')).filter(node =>
    baseClass(node, 'v2-chat-screen_scroller'));
  if (scrollers.length !== 1) return fail('scroller-mismatch');
  const scroller = scrollers[0];
  const lists = Array.from(scroller.children || []).filter(node => baseClass(node, 'v2-chat-screen_scroll-content'));
  if (lists.length !== 1) return fail('list-mismatch');
  const list = lists[0];
  const rows = Array.from(list.children || []).filter(node => baseClass(node, 'v2-chat-screen_item-wrap'));
  if (rows.length > 5000) return fail('row-limit');
  const articlesById = new Map();
  for (const row of rows) {
    const articles = Array.from(row.querySelectorAll('article')).filter(article => article.hasAttribute('data-chat-message'));
    if (articles.length !== 1) continue;
    const article = articles[0];
    const id = row.getAttribute('id') || article.getAttribute('id');
    if (!id || !ids.includes(id)) continue;
    const voiceNodes = Array.from(article.querySelectorAll('[data-voice-note]'));
    const enabledMarker = voiceNodes.some(node => !['false', '0', 'off', 'none'].includes(
      String(node.getAttribute('data-voice-note') || '').trim().toLowerCase()));
    if (!enabledMarker && !Array.from(article.querySelectorAll('[class]')).some(node =>
      baseClass(node, 'chat-voice-player-v2_row'))) continue;
    if (!articlesById.has(id)) articlesById.set(id, []);
    articlesById.get(id).push({ row, article, note: voiceNodes.length === 1 ? voiceNodes[0] : null });
  }
  const records = [];
  for (const id of ids) {
    const matches = articlesById.get(id) || [];
    if (matches.length !== 1 || !matches[0].note) {
      records.push({ id, status: matches.length === 1 ? 'voice-note-anchor-ambiguous' : 'row-not-unique' });
      continue;
    }
    const { row, article, note } = matches[0];
    const elementToFiber = element => {
      let names;
      try { names = Object.getOwnPropertyNames(element); } catch { return null; }
      const keys = names.filter(name => name.startsWith('__reactFiber$'));
      if (keys.length !== 1) return null;
      const descriptor = ownData(element, keys[0]);
      return descriptor.present && !descriptor.accessor && structuralObject(descriptor.value) ? descriptor.value : null;
    };
    const fiber = elementToFiber(note);
    if (!fiber) { records.push({ id, status: 'fiber-unavailable' }); continue; }
    let current = fiber;
    let hostRoot = null;
    let parentVerified = true;
    let structuralVisits = 0;
    let propsLinks = 0;
    let candidates = [];
    const seenFibers = new Set();
    while (current && structuralVisits < 256) {
      structuralVisits++;
      if (seenFibers.has(current)) { parentVerified = false; break; }
      seenFibers.add(current);
      const tag = ownData(current, 'tag');
      if (tag.present && !tag.accessor && tag.value === 3) { hostRoot = current; break; }
      const parent = ownData(current, 'return');
      if (!parent.present || parent.accessor || !structuralObject(parent.value)) { parentVerified = false; break; }
      const parentFiber = parent.value;
      const child = ownData(parentFiber, 'child');
      let member = child.present && !child.accessor ? child.value : null;
      let found = false;
      const seenSiblings = new Set();
      while (member && structuralVisits < 256) {
        structuralVisits++;
        if (member === current) { found = true; break; }
        if (seenSiblings.has(member)) break;
        seenSiblings.add(member);
        const sibling = ownData(member, 'sibling');
        if (!sibling.present || sibling.accessor) break;
        member = sibling.value;
      }
      if (!found) { parentVerified = false; break; }
      if (propsLinks < 12) {
        const props = ownData(current, 'memoizedProps');
        propsLinks++;
        if (props.present && !props.accessor && plainObject(props.value)) {
          const messageId = ownData(props.value, 'messageId');
          if (messageId.present && !messageId.accessor && messageId.value === id.slice(7)) candidates.push(props.value);
        }
      }
      const parentData = ownData(current, 'return');
      current = parentData.value;
    }
    if (!hostRoot || !parentVerified) {
      records.push({ id, status: 'committed-owner-unverified' });
      continue;
    }
    const rootState = ownData(hostRoot, 'stateNode');
    const rootCurrent = rootState.present && !rootState.accessor && structuralObject(rootState.value)
      ? ownData(rootState.value, 'current') : { present: false };
    if (!rootCurrent.present || rootCurrent.accessor || rootCurrent.value !== hostRoot) {
      records.push({ id, status: 'committed-root-stale' });
      continue;
    }
    if (candidates.length !== 1) {
      records.push({ id, status: candidates.length ? 'source-ambiguous' : 'source-missing' });
      continue;
    }
    const audio = ownData(candidates[0], 'audioUrl');
    if (!audio.present || audio.accessor || typeof audio.value !== 'string' || !audio.value || audio.value.length > 8192) {
      records.push({ id, status: audio.accessor ? 'source-accessor' : 'source-invalid' });
      continue;
    }
    // Prove the source is still the committed value after the bounded walk.
    if (!note.isConnected || !article.isConnected || !row.isConnected ||
        (row.getAttribute('id') || article.getAttribute('id')) !== id || !main.contains(article) || !scroller.contains(list)) {
      records.push({ id, status: 'row-changed' });
      continue;
    }
    const recheck = ownData(candidates[0], 'audioUrl');
    records.push(recheck.present && !recheck.accessor && recheck.value === audio.value
      ? { id, status: 'source-found', raw: audio.value }
      : { id, status: 'source-changed' });
  }
  return location.href === frozenHref
    ? { ok: true, status: 'complete', records }
    : fail('source-changed');
}

function cinderACEKindroidNormalizeAudioUrl(raw) {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 8192 || /[\u0000-\u001f\u007f\\]/.test(raw)) return null;
  const absolute = /^https:\/\//i.test(raw);
  let url;
  try {
    if (absolute) {
      const rawPath = raw.match(/^https:\/\/[^/?#]*([^?#]*)/i)?.[1] || '';
      if (!rawPath || rawPath.split('/').slice(1).some(segment => {
        let decoded;
        try { decoded = decodeURIComponent(segment); } catch { return true; }
        return decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\');
      })) return null;
      url = new URL(raw);
    }
    else {
      if (/^(?:\/\/|[a-z][a-z0-9+.-]*:)/i.test(raw) || raw.includes('#')) return null;
      const path = raw.replace(/^\/+/, '');
      if (!path || path.split('/').some(segment => {
        let decoded;
        try { decoded = decodeURIComponent(segment); } catch { return true; }
        return decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\');
      })) return null;
      url = new URL('https://storage.kindroid.ai/' + path);
    }
  } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'storage.kindroid.ai' || url.port || url.username || url.password || url.hash) return null;
  const pathSegments = url.pathname.split('/').slice(1);
  if (!pathSegments.length || pathSegments[pathSegments.length - 1] === '' || pathSegments.some(segment => {
    let decoded;
    try { decoded = decodeURIComponent(segment); } catch { return true; }
    return decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\');
  })) return null;
  return url.href;
}

async function handleCinderACEKindroidV2AudioSources(message, sender, chromeApi = chrome) {
  const unavailable = status => ({ success: false, status, records: [] });
  const frozenHref = message?.frozenHref;
  const ids = message?.ids;
  const expected = message?.expected;
  const expectedDocumentId = message?.expectedDocumentId;
  if (!sender || sender.id !== chromeApi.runtime.id || !sender.tab || sender.frameId !== 0 ||
      typeof sender.documentId !== 'string' || typeof sender.url !== 'string' || !Array.isArray(ids) ||
      ids.length < 1 || ids.length > 256 || ids.some(id => typeof id !== 'string' ||
        !/^v2-msg-[A-Za-z0-9_-]{1,200}$/.test(id)) || new Set(ids).size !== ids.length ||
      (expected !== undefined && (!Array.isArray(expected) || expected.length !== ids.length ||
        expected.some(record => !record || typeof record.id !== 'string' || typeof record.url !== 'string')))) {
    return unavailable('sender-invalid');
  }
  let pageUrl;
  try { pageUrl = new URL(sender.url); } catch { return unavailable('sender-invalid'); }
  if (pageUrl.origin !== 'https://kindroid.ai' || !/^\/v2\/chat\/[^/]+\/?$/.test(pageUrl.pathname) || sender.url !== frozenHref) {
    return unavailable('source-mismatch');
  }
  if ((expected !== undefined && typeof expectedDocumentId !== 'string') ||
      (expectedDocumentId !== undefined && sender.documentId !== expectedDocumentId)) return unavailable('document-mismatch');
  if (typeof chromeApi.scripting?.executeScript !== 'function' || typeof chromeApi.tabs?.get !== 'function') return unavailable('api-unavailable');
  let tab;
  try { tab = await chromeApi.tabs.get(sender.tab.id); } catch { return unavailable('tab-unavailable'); }
  if (!tab || tab.id !== sender.tab.id || tab.url !== frozenHref) return unavailable('source-mismatch');
  let result;
  try {
    const executions = await chromeApi.scripting.executeScript({
      target: { tabId: sender.tab.id, documentIds: [sender.documentId] },
      world: 'MAIN', func: cinderACEKindroidV2MainAudioSources, args: [frozenHref, ids]
    });
    const execution = Array.isArray(executions)
      ? executions.filter(item => item.frameId === 0 && item.documentId === sender.documentId) : [];
    if (execution.length !== 1 || execution[0].result?.ok !== true || !Array.isArray(execution[0].result.records)) {
      return unavailable(execution[0]?.result?.status || 'execution-unverified');
    }
    result = execution[0].result;
  } catch { return unavailable('execution-unavailable'); }
  try { tab = await chromeApi.tabs.get(sender.tab.id); } catch { return unavailable('tab-unavailable'); }
  if (!tab || tab.id !== sender.tab.id || tab.url !== frozenHref) return unavailable('source-mismatch');
  const byId = new Map(result.records.map(record => [record.id, record]));
  if (byId.size !== ids.length || ids.some(id => !byId.has(id))) return unavailable('result-mismatch');
  const expectedById = new Map((expected || []).map(record => [record.id, record.url]));
  if (expectedById.size !== (expected || []).length || ids.some(id => expected && !expectedById.has(id))) {
    return unavailable('request-invalid');
  }
  const records = ids.map(id => {
      const record = byId.get(id);
      const url = record.status === 'source-found' ? cinderACEKindroidNormalizeAudioUrl(record.raw) : null;
      if (!url) return { id, status: record.status === 'source-found' ? 'source-unsupported' : record.status };
      if (expected && expectedById.get(id) !== url) return { id, status: 'source-changed' };
      return expected ? { id, status: 'ready' } : { id, status: 'ready', url };
    });
  return { success: true, status: 'complete', sourceDocumentId: sender.documentId, records };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { cinderACEKindroidV2MainAudioSources, cinderACEKindroidNormalizeAudioUrl, handleCinderACEKindroidV2AudioSources };
}
