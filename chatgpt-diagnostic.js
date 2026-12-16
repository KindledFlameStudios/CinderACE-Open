// CinderACE ChatGPT virtualization diagnostic.
//
// Paste this entire file into DevTools on an open ChatGPT conversation.
// It performs bounded, observational DOM/scroll probes only. It omits page
// location/title, conversation text, raw stable DOM values, and raw selectors.
// It never clicks controls, sends messages, or moves a target discovered late.

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    const pending = api.run(root);
    if (pending && typeof pending.catch === 'function') {
      pending.catch(function () {
        if (root && root.console && typeof root.console.log === 'function') {
          root.console.log(JSON.stringify({
            schemaVersion: 3,
            platform: 'chatgpt',
            error: 'diagnostic-failed',
            privacy: {
              pageLocation: 'omitted',
              documentTitle: 'omitted',
              conversationText: 'omitted',
              stableDomIdentifiers: 'omitted; public IDs are run-local opaque labels',
              rawSelectors: 'omitted'
            }
          }));
        }
      });
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TURN_SELECTOR = '[data-testid^="conversation-turn-"]';
  const STABLE_ATTRIBUTES = [
    'data-testid',
    'data-message-id',
    'data-message-author-role'
  ];
  const LIMITS = Object.freeze({
    maxTurns: 60,
    maxIterations: 60,
    maxDurationMs: 6000,
    settleMs: 40,
    restorationSettleMs: 40,
    maxScrollAncestors: 24,
    maxScrollTargets: 60,
    maxSelectorMatches: 2,
    maxInternalIdentifierLength: 512,
    maxPublicTextLength: 4096,
    maxScrollAdvancePx: 120000
  });

  function privacyDeclaration() {
    return {
      pageLocation: 'omitted; no location value is read or emitted',
      documentTitle: 'omitted; no title value is read or emitted',
      queryAndHash: 'omitted',
      conversationText: 'omitted; only bounded text lengths are emitted',
      contentFingerprints: 'omitted',
      stableDomIdentifiers: 'omitted; public IDs are run-local opaque labels',
      rawSelectors: 'omitted; selectors remain in memory only for re-querying'
    };
  }

  function safeScalar(value, limit) {
    if (value === null || value === undefined) return null;
    const max = limit || 160;
    return String(value)
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);
  }

  function finiteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function queryAll(rootNode, selector) {
    const limit = selector === TURN_SELECTOR
      ? LIMITS.maxTurns
      : LIMITS.maxSelectorMatches;
    return queryAllBounded(rootNode, selector, limit);
  }

  // Read only a bounded sample from every selector result. The DOM collection's
  // length is retained separately when it is a finite, reliable count, so
  // uniqueness and turn-window truncation do not require materializing all
  // matching nodes.
  function queryAllBounded(rootNode, selector, limit) {
    if (!rootNode || typeof rootNode.querySelectorAll !== 'function') {
      return {
        nodes: [],
        error: 'query-api-unavailable',
        totalCount: null,
        totalCountKnown: false,
        truncated: false,
        sampledCount: 0
      };
    }
    try {
      const collection = rootNode.querySelectorAll(selector);
      const rawLength = collection && collection.length;
      const totalCountKnown = typeof rawLength === 'number' &&
        Number.isFinite(rawLength) &&
        rawLength >= 0;
      const totalCount = totalCountKnown ? Math.floor(rawLength) : null;
      const sampleLimit = typeof limit === 'number' && Number.isFinite(limit)
        ? Math.max(0, Math.floor(limit))
        : 0;
      const sampleCount = totalCountKnown
        ? Math.min(totalCount, sampleLimit)
        : sampleLimit;
      const nodes = [];
      for (let index = 0; index < sampleCount; index++) {
        let node = null;
        try {
          node = collection[index] || null;
        } catch (error) {
          node = null;
        }
        if (node) nodes.push(node);
      }
      return {
        nodes: nodes,
        error: null,
        totalCount: totalCount,
        totalCountKnown: totalCountKnown,
        truncated: totalCountKnown && totalCount > sampleLimit,
        sampledCount: nodes.length
      };
    } catch (error) {
      return {
        nodes: [],
        error: 'query-error',
        totalCount: null,
        totalCountKnown: false,
        truncated: false,
        sampledCount: 0
      };
    }
  }

  function queryOne(rootNode, selector) {
    const result = queryAllBounded(rootNode, selector, 1);
    return result.nodes[0] || null;
  }

  function escapeCss(value, cssApi) {
    const text = String(value === null || value === undefined ? '' : value);
    const css = cssApi || (typeof CSS !== 'undefined' ? CSS : null);
    if (css && typeof css.escape === 'function') return css.escape(text);

    let escaped = '';
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      const character = text[index];
      if (code === 0) {
        escaped += '\\FFFD ';
      } else if ((code >= 1 && code <= 31) || code === 127) {
        escaped += '\\' + code.toString(16) + ' ';
      } else if (index === 0 && code >= 48 && code <= 57) {
        escaped += '\\3' + character + ' ';
      } else if (
        index === 1 &&
        text.charCodeAt(0) === 45 &&
        code >= 48 &&
        code <= 57
      ) {
        escaped += '\\3' + character + ' ';
      } else if (
        code >= 128 ||
        code === 45 ||
        code === 95 ||
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122)
      ) {
        escaped += character;
      } else {
        escaped += '\\' + character;
      }
    }
    return escaped;
  }

  function readAttribute(element, name) {
    if (!element || typeof element.getAttribute !== 'function') return null;
    try {
      const raw = element.getAttribute(name);
      if (raw === null || raw === undefined) return null;
      // Never truncate identity-bearing values: two long IDs with the same
      // prefix must remain distinguishable in private in-memory evidence.
      // Selector construction rejects overlong values separately.
      const value = String(raw);
      return value || null;
    } catch (error) {
      return null;
    }
  }

  function findAttribute(element, name) {
    const ownValue = readAttribute(element, name);
    if (ownValue) return { value: ownValue, source: 'turn' };

    const nested = queryOne(element, '[' + name + ']');
    const nestedValue = readAttribute(nested, name);
    if (nestedValue) return { value: nestedValue, source: 'descendant' };
    return { value: null, source: null };
  }

  function stableAttributes(element) {
    return {
      dataTestid: findAttribute(element, 'data-testid').value,
      dataMessageId: findAttribute(element, 'data-message-id').value,
      dataMessageAuthorRole: findAttribute(element, 'data-message-author-role').value
    };
  }

  function stableAttributeSources(element) {
    return {
      dataTestid: findAttribute(element, 'data-testid').source,
      dataMessageId: findAttribute(element, 'data-message-id').source,
      dataMessageAuthorRole: findAttribute(element, 'data-message-author-role').source
    };
  }

  function stableAttributePresence(attributes) {
    return {
      dataTestid: Boolean(attributes && attributes.dataTestid),
      dataMessageId: Boolean(attributes && attributes.dataMessageId),
      dataMessageAuthorRole: Boolean(
        attributes && attributes.dataMessageAuthorRole
      )
    };
  }

  function stableIdentity(attributes) {
    if (attributes && attributes.dataMessageId) {
      return {
        key: 'message-id:' + attributes.dataMessageId,
        stable: true,
        attribute: 'data-message-id'
      };
    }
    if (attributes && attributes.dataTestid) {
      return {
        key: 'testid:' + attributes.dataTestid,
        stable: true,
        attribute: 'data-testid'
      };
    }
    return { key: null, stable: false, attribute: null };
  }

  function isConnected(element, doc) {
    if (!element) return false;
    const connectedFlag = typeof element.isConnected === 'boolean'
      ? element.isConnected
      : null;
    let contained = null;
    try {
      if (
        doc &&
        doc.documentElement &&
        typeof doc.documentElement.contains === 'function'
      ) {
        contained = Boolean(doc.documentElement.contains(element));
      }
    } catch (error) {
      contained = false;
    }
    if (connectedFlag === false || contained === false) return false;
    if (connectedFlag === true || contained === true) return true;
    return false;
  }

  function documentScrollingCandidate(doc) {
    return doc && (
      doc.scrollingElement || doc.documentElement || doc.body
    ) || null;
  }

  function targetConnectivity(doc, entry) {
    if (!entry || entry.kind === 'window') {
      return {
        valid: true,
        isConnected: true,
        activeDocumentTarget: true
      };
    }

    const connected = isConnected(entry.target, doc);
    const activeDocumentTarget = entry.kind !== 'document' ||
      documentScrollingCandidate(doc) === entry.target;
    return {
      valid: connected && activeDocumentTarget,
      isConnected: connected,
      activeDocumentTarget: activeDocumentTarget
    };
  }

  function selectorReason(matchCount, queryError, hasSelector) {
    if (!hasSelector) return 'no-stable-selector';
    if (queryError) return queryError;
    if (matchCount === null || matchCount === undefined) {
      return 'match-count-unknown';
    }
    if (matchCount === 0) return 'no-match';
    if (matchCount > 1) return 'multiple-matches';
    return null;
  }

  function selectorIdentifierAllowed(value) {
    return typeof value === 'string' &&
      value.length <= LIMITS.maxInternalIdentifierLength;
  }

  function stableSelectorInfo(element, doc, cssApi) {
    const candidates = [];
    let overlongIdentifier = false;
    const ownMessageId = readAttribute(element, 'data-message-id');
    const ownTestid = readAttribute(element, 'data-testid');
    const nestedMessageId = ownMessageId
      ? null
      : readAttribute(queryOne(element, '[data-message-id]'), 'data-message-id');

    if (ownMessageId && selectorIdentifierAllowed(ownMessageId)) {
      candidates.push({
        selector: '[data-message-id="' + escapeCss(ownMessageId, cssApi) + '"]',
        attribute: 'data-message-id'
      });
    } else if (ownMessageId) {
      overlongIdentifier = true;
    }
    if (ownTestid && selectorIdentifierAllowed(ownTestid)) {
      candidates.push({
        selector: '[data-testid="' + escapeCss(ownTestid, cssApi) + '"]',
        attribute: 'data-testid'
      });
    } else if (ownTestid) {
      overlongIdentifier = true;
    }
    if (nestedMessageId && selectorIdentifierAllowed(nestedMessageId)) {
      candidates.push({
        selector:
          TURN_SELECTOR +
          ':has([data-message-id="' +
          escapeCss(nestedMessageId, cssApi) +
          '"])',
        attribute: 'data-message-id (descendant)'
      });
    } else if (nestedMessageId) {
      overlongIdentifier = true;
    }

    let firstInspection = null;
    for (const candidate of candidates) {
      const result = queryAll(doc, candidate.selector);
      const inspected = {
        selector: candidate.selector,
        attribute: candidate.attribute,
        matchCount: result.error ? null : result.totalCount,
        matchCountExact: Boolean(result.totalCountKnown),
        matchCountTruncated: Boolean(result.truncated),
        queryError: result.error,
        unique: !result.error &&
          result.totalCountKnown &&
          result.totalCount === 1
      };
      if (!firstInspection) firstInspection = inspected;
      // A stable attribute may be duplicated while another stable attribute
      // still uniquely identifies this row. Accept only that genuinely
      // unambiguous path; otherwise retain the first bounded failure below.
      if (inspected.unique) {
        return Object.assign(inspected, {
          indeterminate: false,
          reason: null
        });
      }
    }
    if (firstInspection) {
      return Object.assign(firstInspection, {
        indeterminate: true,
        reason: selectorReason(
          firstInspection.matchCount,
          firstInspection.queryError,
          true
        )
      });
    }
    return {
      selector: null,
      attribute: null,
      matchCount: null,
      matchCountExact: false,
      matchCountTruncated: false,
      queryError: null,
      unique: false,
      indeterminate: true,
      reason: overlongIdentifier
        ? 'stable-identifier-too-long'
        : selectorReason(0, null, false)
    };
  }

  function freshQuery(doc, selectorInfo, original) {
    if (!selectorInfo || !selectorInfo.selector) {
      return {
        attempted: false,
        selector: null,
        attribute: null,
        matchCount: null,
        matchCountExact: false,
        matchCountTruncated: false,
        found: false,
        unique: false,
        sameNode: false,
        indeterminate: true,
        reason: 'no-stable-selector',
        queryError: null,
        node: null
      };
    }

    const result = queryAll(doc, selectorInfo.selector);
    const matchCount = result.error ? null : result.totalCount;
    const matchCountExact = Boolean(result.totalCountKnown);
    const unique = !result.error &&
      matchCountExact &&
      matchCount === 1;
    const node = unique ? result.nodes[0] : null;
    return {
      attempted: true,
      selector: selectorInfo.selector,
      attribute: selectorInfo.attribute,
      matchCount: matchCount,
      matchCountExact: matchCountExact,
      matchCountTruncated: Boolean(result.truncated),
      found: unique,
      unique: unique,
      sameNode: unique && node === original,
      indeterminate: !unique,
      reason: selectorReason(
        matchCount,
        result.error,
        true
      ),
      queryError: result.error,
      node: node
    };
  }

  // Public fresh-query evidence deliberately has no selector or raw attribute.
  function publicFreshQuery(result) {
    return {
      attempted: result.attempted,
      matchCount: result.matchCount,
      matchCountExact: Boolean(result.matchCountExact),
      matchCountTruncated: Boolean(result.matchCountTruncated),
      found: result.found,
      unique: result.unique,
      sameNode: result.sameNode,
      indeterminate: result.indeterminate,
      reason: result.reason,
      queryError: result.queryError
    };
  }

  function normalizedRole(element, attributes) {
    const raw = readAttribute(element, 'data-turn') ||
      (attributes && attributes.dataMessageAuthorRole);
    if (raw) {
      const role = raw.toLowerCase();
      if (
        role === 'user' ||
        role === 'assistant' ||
        role === 'system' ||
        role === 'tool'
      ) {
        return { role: role, source: 'data attribute' };
      }
      return { role: 'unknown', source: 'data attribute' };
    }
    if (queryOne(element, 'div[class*="markdown"], div[class*="prose"]')) {
      return { role: 'assistant', source: 'markdown/prose structure' };
    }
    return { role: null, source: 'not-detected' };
  }

  function directOuterContent(element) {
    const scoped = queryOne(element, ':scope > div > div');
    if (scoped) return scoped;
    try {
      const first = element && element.children && element.children[0];
      return (first && first.children && first.children[0]) || null;
    } catch (error) {
      return null;
    }
  }

  function textLength(element) {
    const info = textLengthInfo(element);
    return info.length;
  }

  function textLengthInfo(element) {
    if (!element) return { length: 0, truncated: false };
    try {
      const raw = element.textContent;
      if (typeof raw !== 'string') return { length: 0, truncated: false };
      return {
        length: Math.min(raw.length, LIMITS.maxPublicTextLength),
        truncated: raw.length > LIMITS.maxPublicTextLength
      };
    } catch (error) {
      return { length: null, truncated: false };
    }
  }

  function contentInfo(element, attributes) {
    const markdown = queryOne(element, 'div[class*="markdown"]');
    const prose = queryOne(element, 'div[class*="prose"]');
    const authorRole = queryOne(element, '[data-message-author-role]');
    const outer = directOuterContent(element);

    if (markdown) {
      const info = textLengthInfo(markdown);
      return { source: 'markdown div', length: info.length, truncated: info.truncated };
    }
    if (prose) {
      const info = textLengthInfo(prose);
      return { source: 'prose div', length: info.length, truncated: info.truncated };
    }
    if (authorRole || (attributes && attributes.dataMessageAuthorRole)) {
      const info = textLengthInfo(authorRole || element);
      return {
        source: 'data-message-author-role element',
        length: info.length,
        truncated: info.truncated
      };
    }
    if (outer) {
      const info = textLengthInfo(outer);
      return { source: ':scope > div > div', length: info.length, truncated: info.truncated };
    }
    const info = textLengthInfo(element);
    return { source: 'turn element', length: info.length, truncated: info.truncated };
  }

  function describeTurn(element, doc, index, cssApi) {
    if (!element) {
      return {
        element: null,
        index: index,
        internalKey: null,
        stableIdAvailable: false,
        isConnected: false,
        stableAttributes: {
          dataTestid: null,
          dataMessageId: null,
          dataMessageAuthorRole: null
        },
        stableAttributeSources: {
          dataTestid: null,
          dataMessageId: null,
          dataMessageAuthorRole: null
        },
        stableSelector: null,
        stableSelectorAttribute: null,
        stableSelectorMatchCount: null,
        stableSelectorMatchCountExact: false,
        stableSelectorMatchCountTruncated: false,
        stableSelectorQueryError: null,
        stableSelectorIndeterminate: true,
        stableSelectorReason: 'no-turn-node',
        role: null,
        roleSource: 'not-detected',
        contentSource: 'unavailable',
        textLength: 0,
        textLengthTruncated: false
      };
    }

    const attributes = stableAttributes(element);
    const sources = stableAttributeSources(element);
    const identity = stableIdentity(attributes);
    const selector = stableSelectorInfo(element, doc, cssApi);
    const role = normalizedRole(element, attributes);
    const content = contentInfo(element, attributes);
    return {
      element: element,
      index: index,
      internalKey: identity.key,
      stableIdAvailable: identity.stable,
      isConnected: isConnected(element, doc),
      stableAttributes: attributes,
      stableAttributeSources: sources,
      stableSelector: selector.selector,
      stableSelectorAttribute: selector.attribute,
      stableSelectorMatchCount: selector.matchCount,
      stableSelectorMatchCountExact: Boolean(selector.matchCountExact),
      stableSelectorMatchCountTruncated: Boolean(selector.matchCountTruncated),
      stableSelectorQueryError: selector.queryError,
      stableSelectorIndeterminate: Boolean(selector.indeterminate),
      stableSelectorReason: selector.reason,
      role: role.role,
      roleSource: role.source,
      contentSource: content.source,
      textLength: content.length,
      textLengthTruncated: Boolean(content.truncated)
    };
  }

  function createOpaqueLabels() {
    const stableLabels = new Map();
    const stableKeyCollisions = new Set();
    const nodeLabels = new WeakMap();
    let nextNumber = 1;

    function nextLabel() {
      const number = String(nextNumber++);
      return 'turn-' + number.padStart(4, '0');
    }

    function labelFor(element, internalKey) {
      if (internalKey) {
        const records = stableLabels.get(internalKey) || [];
        if (element && (typeof element === 'object' || typeof element === 'function')) {
          const existing = records.find(function (record) {
            return record.element === element;
          });
          if (existing) return existing.label;
          const label = nextLabel();
          if (records.length > 0) stableKeyCollisions.add(internalKey);
          records.push({ element: element, label: label });
          stableLabels.set(internalKey, records);
          return label;
        }
        // A key-level label is safe only while exactly one observed node has
        // that identity. Once a collision is seen, allocate a fresh opaque
        // label instead of mapping ambiguous occurrences together.
        if (records.length === 1 && !stableKeyCollisions.has(internalKey)) {
          return records[0].label;
        }
        return nextLabel();
      }
      if (element && (typeof element === 'object' || typeof element === 'function')) {
        if (!nodeLabels.has(element)) nodeLabels.set(element, nextLabel());
        return nodeLabels.get(element);
      }
      return nextLabel();
    }

    function labelForKey(internalKey) {
      if (!internalKey) return null;
      return labelFor(null, internalKey);
    }

    return {
      labelFor: labelFor,
      labelForKey: labelForKey
    };
  }

  function publicTurnDescription(description, labels) {
    const label = labels.labelFor(description.element, description.internalKey);
    return {
      index: description.index,
      id: label,
      stableIdAvailable: description.stableIdAvailable,
      isConnected: description.isConnected,
      // Presence and source are useful evidence; raw attribute values are not.
      stableAttributes: stableAttributePresence(description.stableAttributes),
      stableAttributeSources: description.stableAttributeSources,
      stableSelectorAvailable: Boolean(description.stableSelector),
      stableSelectorMatchCount: description.stableSelectorMatchCount,
      stableSelectorMatchCountExact: description.stableSelectorMatchCountExact,
      stableSelectorMatchCountTruncated:
        description.stableSelectorMatchCountTruncated,
      stableSelectorQueryError: description.stableSelectorQueryError,
      stableSelectorIndeterminate: description.stableSelectorIndeterminate,
      stableSelectorReason: description.stableSelectorReason,
      role: description.role,
      roleSource: description.roleSource,
      contentSource: description.contentSource,
      textLength: description.textLength,
      textLengthTruncated: description.textLengthTruncated
    };
  }

  function computedStyle(root, element) {
    try {
      if (root && typeof root.getComputedStyle === 'function') {
        return root.getComputedStyle(element);
      }
      if (typeof getComputedStyle === 'function') return getComputedStyle(element);
    } catch (error) {
      return null;
    }
    return null;
  }

  function styleOverflow(style, axis) {
    if (!style) return '';
    return String(style[axis] || style.overflow || '').toLowerCase();
  }

  function dimension(element, name) {
    try {
      return finiteNumber(element && element[name]);
    } catch (error) {
      return null;
    }
  }

  function isScrollableElement(root, element) {
    if (!element) return false;
    const style = computedStyle(root, element);
    const overflowY = styleOverflow(style, 'overflowY');
    const overflowX = styleOverflow(style, 'overflowX');
    const scrollHeight = dimension(element, 'scrollHeight');
    const clientHeight = dimension(element, 'clientHeight');
    const scrollWidth = dimension(element, 'scrollWidth');
    const clientWidth = dimension(element, 'clientWidth');
    const hasVerticalRange =
      scrollHeight !== null &&
      clientHeight !== null &&
      scrollHeight > clientHeight + 1;
    const hasHorizontalRange =
      scrollWidth !== null &&
      clientWidth !== null &&
      scrollWidth > clientWidth + 1;
    const controlledOverflow = /auto|scroll|overlay/.test(
      overflowY + ' ' + overflowX
    );
    return hasVerticalRange || hasHorizontalRange || controlledOverflow;
  }

  function elementDescriptor(root, element, kind) {
    const style = computedStyle(root, element);
    return {
      kind: kind,
      tagName: safeScalar(element && element.tagName, 40),
      overflowY: safeScalar(styleOverflow(style, 'overflowY'), 40),
      overflowX: safeScalar(styleOverflow(style, 'overflowX'), 40),
      scrollTop: dimension(element, 'scrollTop'),
      scrollLeft: dimension(element, 'scrollLeft'),
      scrollHeight: dimension(element, 'scrollHeight'),
      clientHeight: dimension(element, 'clientHeight'),
      scrollWidth: dimension(element, 'scrollWidth'),
      clientWidth: dimension(element, 'clientWidth')
    };
  }

  function readScrollCoordinates(root, entry) {
    if (!entry || entry.kind === 'window') {
      let left = finiteNumber(root && root.scrollX);
      let top = finiteNumber(root && root.scrollY);
      if (left === null) left = finiteNumber(root && root.pageXOffset);
      if (top === null) top = finiteNumber(root && root.pageYOffset);
      return {
        left: left,
        top: top,
        observable: { left: left !== null, top: top !== null }
      };
    }

    const target = entry.target;
    const left = dimension(target, 'scrollLeft');
    const top = dimension(target, 'scrollTop');
    return {
      left: left,
      top: top,
      observable: { left: left !== null, top: top !== null }
    };
  }

  function discoverScrollTargets(root, doc, target) {
    const candidates = [];
    const seen = [];
    const add = function (entry) {
      if (!entry || !entry.target || seen.indexOf(entry.target) !== -1) return;
      seen.push(entry.target);
      candidates.push(entry);
    };

    const scrollingElement = documentScrollingCandidate(doc);
    let current = target || null;
    let depth = 0;
    let conversationTargetFound = false;
    while (current && depth < LIMITS.maxScrollAncestors) {
      if (
        current !== scrollingElement &&
        isScrollableElement(root, current)
      ) {
        add({
          kind: 'element',
          target: current,
          depth: depth,
          conversationRelevant: Boolean(target && !conversationTargetFound)
        });
        if (target) conversationTargetFound = true;
      }
      current = current.parentElement || null;
      depth++;
    }

    // Keep walking bounded, but make an omitted ancestor explicit. The
    // caller latches this metadata and fails closed; the omitted node itself
    // is never inspected or emitted.
    candidates.discoveryTruncated = Boolean(current);

    if (scrollingElement) {
      add({
        kind: 'document',
        target: scrollingElement,
        depth: 'document',
        conversationRelevant: false
      });
    }
    add({
      kind: 'window',
      target: root,
      depth: 'window',
      conversationRelevant: false
    });
    return candidates;
  }

  function noteDiscoveryTruncation(discoveryState, phase) {
    if (!discoveryState) return;
    discoveryState.discoveryTruncated = true;
    discoveryState.ancestorCapReached = true;
    noteDiscoveryPhase(discoveryState, phase);
  }

  function noteDiscoveryPhase(discoveryState, phase) {
    if (!discoveryState) return;
    if (
      phase &&
      Array.isArray(discoveryState.phases) &&
      discoveryState.phases.length < LIMITS.maxTurns &&
      discoveryState.phases.indexOf(phase) === -1
    ) {
      discoveryState.phases.push(phase);
    }
  }

  function noteTargetRegistryCap(discoveryState, phase) {
    if (!discoveryState) return;
    discoveryState.discoveryTruncated = true;
    discoveryState.targetRegistryCapReached = true;
    noteDiscoveryPhase(discoveryState, phase);
  }

  function createTargetDirectionState() {
    return {
      eligible: false,
      positiveRangeProbed: false,
      rangeAtLastProbe: null,
      movementOpportunityVerified: false,
      exhausted: false,
      boundary: false,
      ineligibleReason: null,
      probed: false,
      accounted: false,
      accountedBy: null,
      probeCount: 0,
      exhaustionRange: null,
      rangeReopenedCount: 0,
      rangeChangedAfterExhaustion: false,
      exhaustionTop: null,
      boundaryResetCount: 0,
      boundaryChangedAfterExhaustion: false,
      reprobePending: false
    };
  }

  function registerInitialScrollTarget(
    root,
    doc,
    registry,
    candidate,
    discoveryState,
    phase
  ) {
    const existing = registry.find(function (entry) {
      return entry.target === candidate.target;
    });
    if (existing) {
      existing.conversationRelevant = existing.conversationRelevant ||
        Boolean(candidate.conversationRelevant);
      return existing;
    }

    if (registry.length >= LIMITS.maxScrollTargets) {
      noteTargetRegistryCap(discoveryState, phase);
      return null;
    }

    const connectivity = targetConnectivity(doc, candidate);

    const entry = {
      key: 'scroll-' + String(registry.length + 1).padStart(3, '0'),
      kind: candidate.kind,
      target: candidate.target,
      depth: candidate.depth,
      capturePhase: 'before-traversal',
      capturedBeforeTraversal: true,
      conversationRelevant: Boolean(candidate.conversationRelevant),
      connectedBeforeTraversal: connectivity.valid,
      connectivity: {
        beforeTraversal: connectivity.valid,
        beforeProbe: [],
        afterProbe: [],
        final: null,
        isConnectedBeforeTraversal: connectivity.isConnected,
        activeDocumentTargetBeforeTraversal: connectivity.activeDocumentTarget,
        isConnectedBeforeProbe: [],
        isConnectedAfterProbe: [],
        activeDocumentTargetBeforeProbe: [],
        activeDocumentTargetAfterProbe: [],
        isConnectedFinal: null,
        activeDocumentTargetFinal: null
      },
      verticalRangeObserved: null,
      directionState: {
        upward: createTargetDirectionState(),
        downward: createTargetDirectionState()
      },
      duplicateOf: null,
      original: readScrollCoordinates(root, candidate),
      descriptor: candidate.kind === 'window'
        ? {
          kind: 'window',
          scrollX: readScrollCoordinates(root, candidate).left,
          scrollY: readScrollCoordinates(root, candidate).top
        }
        : elementDescriptor(root, candidate.target, candidate.kind)
    };
    const initialRange = scrollRange(root, doc, entry);
    entry.verticalRangeObserved = initialRange.maxTop;
    entry.initialVerticalRangeObserved = initialRange.maxTop;
    entry.verticalRangeKnown = initialRange.maxTop !== null;
    entry.verticalCoordinatesObservable = entry.original.top !== null;
    entry.verticalRangeUnknownDuringRun = false;
    entry.verticalRangeChangedDuringRun = false;
    entry.verticalRangeBecamePositive = false;
    entry.rangeTopologyChangePhases = [];
    entry.verticalCoordinatesUnknownDuringRun = false;
    entry.verticalRangeReason = initialRange.maxTop === null
      ? 'vertical-scroll-range-unknown'
      : initialRange.maxTop > 0
        ? null
        : 'vertical-scroll-range-unavailable';
    entry.lastVerticalMoveSourceKey = null;
    entry.hasObservedScrollState = false;
    entry.lastObservedVerticalTop = null;
    entry.lastObservedVerticalRange = null;
    registry.push(entry);
    if (registry.length >= LIMITS.maxScrollTargets) {
      noteTargetRegistryCap(discoveryState, phase);
    }
    return entry;
  }

  function discoverInitialTargets(
    root,
    doc,
    registry,
    target,
    discoveryState,
    phase
  ) {
    const candidates = discoverScrollTargets(root, doc, target);
    if (candidates.discoveryTruncated) {
      noteDiscoveryTruncation(discoveryState, phase);
    }
    candidates.forEach(function (candidate) {
      registerInitialScrollTarget(
        root,
        doc,
        registry,
        candidate,
        discoveryState,
        phase
      );
    });
  }

  function noteTargetConnectivity(entry, phase, connected) {
    if (!entry || !entry.connectivity) return;
    if (Array.isArray(entry.connectivity[phase])) {
      entry.connectivity[phase].push(connected);
    } else {
      entry.connectivity[phase] = connected;
    }
  }

  function checkCapturedTargetConnectivity(doc, registry, phase) {
    let hazard = null;
    (registry || []).forEach(function (entry) {
      if (!entry || entry.kind === 'window') return;
      const connectivity = targetConnectivity(doc, entry);
      noteTargetConnectivity(entry, phase, connectivity.valid);
      if (entry.connectivity) {
        if (phase === 'before-traversal') {
          entry.connectivity.isConnectedBeforeTraversal = connectivity.isConnected;
          entry.connectivity.activeDocumentTargetBeforeTraversal =
            connectivity.activeDocumentTarget;
        } else if (phase === 'before-probe') {
          entry.connectivity.isConnectedBeforeProbe.push(connectivity.isConnected);
          entry.connectivity.activeDocumentTargetBeforeProbe.push(
            connectivity.activeDocumentTarget
          );
        } else if (phase === 'after-probe') {
          entry.connectivity.isConnectedAfterProbe.push(connectivity.isConnected);
          entry.connectivity.activeDocumentTargetAfterProbe.push(
            connectivity.activeDocumentTarget
          );
        } else if (phase === 'before-move') {
          entry.connectivity.isConnectedBeforeMove = connectivity.isConnected;
          entry.connectivity.activeDocumentTargetBeforeMove =
            connectivity.activeDocumentTarget;
        }
      }
      const invalidBeforeTraversal = entry.connectedBeforeTraversal === false;
      if ((invalidBeforeTraversal || !connectivity.valid) && !hazard) {
        hazard = {
          targetKey: entry.key,
          phase: phase,
          reason: entry.kind === 'document' &&
            (connectivity.isConnected || invalidBeforeTraversal)
            ? 'captured-document-scroll-target-replaced'
            : 'captured-scroll-target-disconnected'
        };
      }
    });
    return hazard;
  }

  function recordLateScrollTargets(
    root,
    doc,
    registry,
    lateTargets,
    nodes,
    discoveryState,
    phase
  ) {
    (nodes || []).forEach(function (node) {
      const candidates = discoverScrollTargets(root, doc, node);
      if (candidates.discoveryTruncated) {
        noteDiscoveryTruncation(discoveryState, phase);
      }
      candidates.forEach(function (candidate) {
        if (lateTargets.length >= LIMITS.maxTurns) return;
        const alreadyCaptured = registry.some(function (entry) {
          return entry.target === candidate.target;
        });
        const alreadyLate = lateTargets.some(function (entry) {
          return entry.target === candidate.target;
        });
        if (alreadyCaptured || alreadyLate) return;
        lateTargets.push({
          key: 'late-scroll-' + String(lateTargets.length + 1).padStart(3, '0'),
          kind: candidate.kind,
          depth: candidate.depth,
          capturedBeforeTraversal: false,
          eligibleForMovement: false,
          reason: 'discovered-after-traversal; never moved',
          firstSeenPhase: phase || null,
          descriptor: candidate.kind === 'window'
            ? { kind: 'window' }
            : elementDescriptor(root, candidate.target, candidate.kind),
          target: candidate.target
        });
      });
    });
  }

  function scrollOffsets(registry, root) {
    return registry.map(function (entry) {
      const coordinates = readScrollCoordinates(root, entry);
      return {
        key: entry.key,
        kind: entry.kind,
        left: coordinates.left,
        top: coordinates.top,
        observable: coordinates.observable,
        capturedBeforeTraversal: entry.capturedBeforeTraversal
      };
    });
  }

  function viewportHeight(root, doc) {
    return (
      finiteNumber(root && root.innerHeight) ||
      dimension(doc && doc.documentElement, 'clientHeight') ||
      dimension(doc && doc.body, 'clientHeight') ||
      0
    );
  }

  function elementRect(element) {
    if (!element || typeof element.getBoundingClientRect !== 'function') return null;
    try {
      const rect = element.getBoundingClientRect();
      const top = finiteNumber(rect && rect.top);
      const bottom = finiteNumber(rect && rect.bottom);
      if (top === null || bottom === null) return null;
      return { top: top, bottom: bottom };
    } catch (error) {
      return null;
    }
  }

  function windowSnapshot(root, doc, registry, labels) {
    const result = queryAllBounded(doc, TURN_SELECTOR, LIMITS.maxTurns);
    const nodes = result.nodes;
    const rows = nodes.map(function (element, index) {
      const identity = stableIdentity(stableAttributes(element));
      const label = labels.labelFor(element, identity.key);
      const selector = stableSelectorInfo(
        element,
        doc,
        root && root.CSS
      );
      return {
        element: element,
        index: index,
        internalKey: identity.key,
        label: label,
        internalWindowId: identity.key || 'node:' + label,
        stableSelectorUnique: selector.unique,
        stableSelectorIndeterminate: Boolean(selector.indeterminate),
        stableSelectorReason: selector.reason,
        stableSelectorMatchCount: selector.matchCount,
        stableSelectorQueryError: selector.queryError
      };
    });
    const rects = rows.map(function (row) { return elementRect(row.element); });
    const geometryAvailable = rects.some(function (rect) { return Boolean(rect); });
    const height = viewportHeight(root, doc);
    const visibleLabels = [];
    const visibleInternalIds = [];

    rows.forEach(function (row, index) {
      const rect = rects[index];
      const visible = geometryAvailable
        ? Boolean(rect && rect.bottom > 0 && rect.top < height)
        : isConnected(row.element, doc);
      if (visible) {
        visibleLabels.push(row.label);
        visibleInternalIds.push(row.internalWindowId);
      }
    });

    observeCurrentVerticalRanges(root, doc, registry, 'window-snapshot');

    return {
      nodes: nodes,
      rows: rows,
      internalIds: rows.map(function (row) { return row.internalWindowId; }),
      nodeRefs: nodes.slice(),
      labels: rows.map(function (row) { return row.label; }),
      visibleLabels: visibleLabels,
      visibleInternalIds: visibleInternalIds,
      mountedCount: result.error ? null : result.totalCount,
      mountedCountExact: Boolean(result.totalCountKnown),
      mountedCountTruncated: Boolean(result.truncated),
      visibleCount: visibleLabels.length,
      sampledCount: nodes.length,
      truncated: Boolean(result.truncated),
      mode: result.error
        ? 'query-error'
        : geometryAvailable
          ? 'viewport-geometry'
          : 'connected-fallback',
      queryError: result.error,
      scrollOffsets: scrollOffsets(registry, root)
    };
  }

  function publicWindow(snapshot, phase, iteration, direction) {
    return {
      phase: phase,
      iteration: iteration,
      direction: direction || null,
      mountedIds: snapshot.labels,
      visibleIds: snapshot.visibleLabels,
      mountedCount: snapshot.mountedCount,
      mountedCountExact: Boolean(snapshot.mountedCountExact),
      mountedCountTruncated: Boolean(snapshot.mountedCountTruncated),
      visibleCount: snapshot.visibleCount,
      sampledCount: snapshot.sampledCount,
      truncated: snapshot.truncated,
      mode: snapshot.mode,
      queryError: snapshot.queryError,
      scrollOffsets: snapshot.scrollOffsets
    };
  }

  function noteWindowEvidence(snapshot, phase, truncationPhases) {
    if (!snapshot || !Array.isArray(truncationPhases)) return;
    if (
      snapshot.truncated ||
      (snapshot.mountedCount !== null && snapshot.mountedCount > LIMITS.maxTurns)
    ) {
      if (truncationPhases.indexOf(phase) === -1) {
        truncationPhases.push(phase);
      }
    }
  }

  function noteTransientEmpty(snapshot, phase, initialTurnCount, phases) {
    if (!snapshot || !Array.isArray(phases)) return false;
    if (
      initialTurnCount > 0 &&
      snapshot.queryError === null &&
      snapshot.mountedCount === 0
    ) {
      if (phases.indexOf(phase) === -1) phases.push(phase);
      return true;
    }
    return false;
  }

  function noteSnapshotEvidence(
    snapshot,
    phase,
    initialTurnCount,
    windowTruncationPhases,
    transientEmptyPhases,
    initialDiscoveryIssuePhases,
    finalWindowIssuePhases,
    windowQueryErrorPhases,
    windowCountUnknownPhases
  ) {
    if (!snapshot) return;
    noteWindowEvidence(snapshot, phase, windowTruncationPhases);

    const isTruncated = Boolean(
      snapshot.truncated ||
      (snapshot.mountedCount !== null &&
        snapshot.mountedCount > LIMITS.maxTurns)
    );
    const isQueryError = snapshot.queryError !== null;
    const isEmpty = !isQueryError && snapshot.mountedCount === 0;

    function addPhase(list, suffix) {
      if (!Array.isArray(list)) return;
      const value = phase + ':' + suffix;
      if (list.indexOf(value) === -1) list.push(value);
    }

    if (!isQueryError && snapshot.mountedCount === null) {
      addPhase(windowCountUnknownPhases, 'count-unknown');
    }

    if (isQueryError) {
      addPhase(windowQueryErrorPhases, 'query-error');
      if (phase === 'initial-probe') {
        addPhase(initialDiscoveryIssuePhases, 'query-error');
      }
      if (phase === 'after-restoration') {
        addPhase(finalWindowIssuePhases, 'query-error');
      }
      return;
    }

    if (isTruncated) {
      if (phase === 'initial-probe') {
        addPhase(initialDiscoveryIssuePhases, 'truncated');
      }
      if (phase === 'after-restoration') {
        addPhase(finalWindowIssuePhases, 'truncated');
      }
    }

    if (isEmpty) {
      if (phase === 'initial-probe') {
        addPhase(initialDiscoveryIssuePhases, 'empty');
      } else if (phase === 'after-restoration') {
        addPhase(finalWindowIssuePhases, 'empty');
      } else if (initialTurnCount > 0) {
        noteTransientEmpty(snapshot, phase, initialTurnCount, transientEmptyPhases);
      }
    }
  }

  function arraysEqual(first, second) {
    if (!first || !second || first.length !== second.length) return false;
    for (let index = 0; index < first.length; index++) {
      if (first[index] !== second[index]) return false;
    }
    return true;
  }

  function sameValueMultiset(first, second) {
    if (!Array.isArray(first) || !Array.isArray(second) || first.length !== second.length) {
      return false;
    }
    const counts = new Map();
    first.forEach(function (value) {
      counts.set(value, (counts.get(value) || 0) + 1);
    });
    second.forEach(function (value) {
      counts.set(value, (counts.get(value) || 0) - 1);
    });
    for (const count of counts.values()) {
      if (count !== 0) return false;
    }
    return true;
  }

  function sameReferenceMultiset(first, second) {
    if (!Array.isArray(first) || !Array.isArray(second) || first.length !== second.length) {
      return false;
    }
    const used = second.map(function () { return false; });
    for (const value of first) {
      let match = -1;
      for (let index = 0; index < second.length; index++) {
        if (!used[index] && second[index] === value) {
          match = index;
          break;
        }
      }
      if (match === -1) return false;
      used[match] = true;
    }
    return true;
  }

  function compareMountedSnapshots(before, after) {
    const comparison = {
      changed: false,
      identityMembershipChanged: false,
      nodeReferenceMembershipChanged: false,
      orderDrift: false,
      nodeReferenceChanged: false,
      referenceOnlyDrift: false,
      reasons: []
    };
    if (!before || !after) {
      comparison.changed = true;
      comparison.reasons.push('snapshot-unavailable');
      return comparison;
    }

    const sameIdentityMembership = sameValueMultiset(
      before.internalIds,
      after.internalIds
    );
    const sameNodeMembership = sameReferenceMultiset(
      before.nodeRefs,
      after.nodeRefs
    );
    const sameIdentityOrder = arraysEqual(before.internalIds, after.internalIds);
    const sameNodeOrder = arraysEqual(before.nodeRefs, after.nodeRefs);
    comparison.identityMembershipChanged = !sameIdentityMembership;
    comparison.nodeReferenceMembershipChanged = !sameNodeMembership;
    comparison.nodeReferenceChanged = !sameNodeOrder;
    comparison.orderDrift = sameIdentityMembership &&
      sameNodeMembership &&
      (!sameIdentityOrder || !sameNodeOrder);
    comparison.referenceOnlyDrift = sameIdentityMembership &&
      !sameNodeMembership;

    if (comparison.identityMembershipChanged) {
      comparison.reasons.push('membership-drift');
    }
    if (comparison.orderDrift) comparison.reasons.push('order-drift');
    if (comparison.referenceOnlyDrift) {
      comparison.reasons.push('node-reference-drift');
    }

    comparison.changed = before.queryError !== after.queryError ||
      before.mountedCount !== after.mountedCount ||
      before.mode !== after.mode ||
      !sameIdentityOrder ||
      !sameNodeOrder;
    return comparison;
  }

  function mountedWindowChanged(before, after) {
    return compareMountedSnapshots(before, after).changed;
  }

  function snapshotIsValid(snapshot) {
    return Boolean(
      snapshot &&
      snapshot.queryError === null &&
      snapshot.mountedCount !== null
    );
  }

  function noteMountedWindowDrift(census, phase, comparison) {
    if (!census || !comparison || !comparison.orderDrift) return;
    census.orderDriftPresent = true;
    incrementBoundedCensus(
      census,
      'orderDriftCount',
      'orderDriftCountCapped',
      1
    );
    noteCensusPhase(census.orderDriftPhases, phase);
  }

  function noteReferenceOnlyDrift(census, phase, comparison) {
    if (!census || !comparison || !comparison.referenceOnlyDrift) return;
    census.referenceOnlyDriftPresent = true;
    incrementBoundedCensus(
      census,
      'referenceOnlyDriftCount',
      'referenceOnlyDriftCountCapped',
      1
    );
    noteCensusPhase(census.referenceOnlyDriftPhases, phase);
  }

  function noteFinalWindowDrift(census, comparison, relation) {
    if (!census || !comparison || !comparison.changed) return;
    const suffix = relation === 'initial' ? 'Initial' : 'Previous';
    const presentField = 'finalWindowVs' + suffix + 'DriftPresent';
    const countField = 'finalWindowVs' + suffix + 'DriftCount';
    const cappedField = 'finalWindowVs' + suffix + 'DriftCountCapped';
    const reasonField = 'finalWindowVs' + suffix + 'DriftReasons';
    census.finalWindowDriftPresent = true;
    incrementBoundedCensus(
      census,
      'finalWindowDriftCount',
      'finalWindowDriftCountCapped',
      1
    );
    noteCensusPhase(census.finalWindowDriftPhases, 'final-window');
    census[presentField] = true;
    incrementBoundedCensus(census, countField, cappedField, 1);
    if (!Array.isArray(census[reasonField])) census[reasonField] = [];
    comparison.reasons.forEach(function (reason) {
      if (
        census[reasonField].length < LIMITS.maxTurns &&
        census[reasonField].indexOf(reason) === -1
      ) {
        census[reasonField].push(reason);
      }
    });
  }

  function noteInitialDiscoveryWindowDrift(discoveryState, before, after) {
    if (!discoveryState || !before || !after) return;
    if (
      before.queryError !== null ||
      after.queryError !== null ||
      before.mountedCount === null ||
      after.mountedCount === null
    ) {
      return;
    }
    const comparison = compareMountedSnapshots(before, after);
    if (!comparison.changed) return;
    discoveryState.initialDiscoveryWindowDrift = true;
    comparison.reasons.forEach(function (reason) {
      if (
        discoveryState.initialDiscoveryWindowDriftReasons.length < LIMITS.maxTurns &&
        discoveryState.initialDiscoveryWindowDriftReasons.indexOf(reason) === -1
      ) {
        discoveryState.initialDiscoveryWindowDriftReasons.push(reason);
      }
    });
  }

  function scrollOffsetsChanged(before, after) {
    if (!before || !after) return false;
    const afterByKey = new Map(after.scrollOffsets.map(function (entry) {
      return [entry.key, entry];
    }));
    return before.scrollOffsets.some(function (entry) {
      const next = afterByKey.get(entry.key);
      if (!next) return false;
      const topChanged =
        entry.observable.top &&
        next.observable.top &&
        entry.top !== next.top;
      return topChanged;
    });
  }

  function scrollTargetMoved(before, after, targetKey) {
    if (!before || !after || !targetKey) return false;
    const beforeEntry = before.scrollOffsets.find(function (entry) {
      return entry.key === targetKey;
    });
    const afterEntry = after.scrollOffsets.find(function (entry) {
      return entry.key === targetKey;
    });
    return Boolean(
      beforeEntry &&
      afterEntry &&
      beforeEntry.observable.top &&
      afterEntry.observable.top &&
      beforeEntry.top !== afterEntry.top
    );
  }

  function noteControlledScrollEffects(registry, before, after, sourceKey) {
    if (!before || !after) return;
    const afterByKey = new Map(after.scrollOffsets.map(function (entry) {
      return [entry.key, entry];
    }));
    (before.scrollOffsets || []).forEach(function (beforeEntry) {
      const afterEntry = afterByKey.get(beforeEntry.key);
      if (!afterEntry || !beforeEntry.observable.top || !afterEntry.observable.top) {
        return;
      }
      if (beforeEntry.top === afterEntry.top) return;
      const entry = (registry || []).find(function (candidate) {
        return candidate.key === beforeEntry.key;
      });
      if (!entry) return;
      entry.lastVerticalMoveSourceKey = sourceKey || null;
      if (sourceKey === entry.key) return;

      ['upward', 'downward'].forEach(function (direction) {
        const state = directionStateFor(entry, direction);
        if (
          !state.exhausted ||
          state.exhaustionTop === null ||
          afterEntry.top === state.exhaustionTop
        ) {
          return;
        }
        state.exhausted = false;
        state.boundary = false;
        state.accounted = false;
        state.reprobePending = true;
        state.boundaryResetCount++;
        state.boundaryChangedAfterExhaustion = true;
      });
    });
  }

  function resetExhaustionState(state, boundaryChanged, rangeChanged) {
    if (!state || !state.exhausted) return;
    state.exhausted = false;
    state.boundary = false;
    state.accounted = false;
    state.reprobePending = true;
    if (boundaryChanged) {
      state.boundaryResetCount++;
      state.boundaryChangedAfterExhaustion = true;
    }
    if (rangeChanged) {
      state.rangeReopenedCount++;
      state.rangeChangedAfterExhaustion = true;
    }
  }

  function rememberScrollState(root, doc, registry, snapshot) {
    const offsets = snapshot && Array.isArray(snapshot.scrollOffsets)
      ? snapshot.scrollOffsets
      : [];
    const byKey = new Map(offsets.map(function (offset) {
      return [offset.key, offset];
    }));
    (registry || []).forEach(function (entry) {
      const offset = byKey.get(entry.key);
      const coordinates = offset || readScrollCoordinates(root, entry);
      const range = observeCurrentVerticalRange(
        root,
        doc,
        entry,
        'remember-scroll-state'
      );
      entry.hasObservedScrollState = true;
      entry.lastObservedVerticalTop = coordinates.top;
      entry.lastObservedVerticalRange = range.maxTop;
    });
  }

  function noteUnexpectedScrollStateChanges(root, doc, registry, snapshot) {
    const offsets = snapshot && Array.isArray(snapshot.scrollOffsets)
      ? snapshot.scrollOffsets
      : [];
    const byKey = new Map(offsets.map(function (offset) {
      return [offset.key, offset];
    }));
    (registry || []).forEach(function (entry) {
      const offset = byKey.get(entry.key);
      const coordinates = offset || readScrollCoordinates(root, entry);
      const currentTop = coordinates.top;
      const currentRange = observeCurrentVerticalRange(
        root,
        doc,
        entry,
        'unexpected-scroll-state'
      ).maxTop;
      if (entry.hasObservedScrollState) {
        const topChanged = entry.lastObservedVerticalTop !== currentTop;
        const rangeChanged = entry.lastObservedVerticalRange !== currentRange;
        if (topChanged || rangeChanged) {
          entry.lastVerticalMoveSourceKey = null;
          ['upward', 'downward'].forEach(function (direction) {
            const state = directionStateFor(entry, direction);
            const boundaryChanged = state.exhausted &&
              state.exhaustionTop !== null &&
              (currentTop === null || currentTop !== state.exhaustionTop);
            const exhaustionRangeChanged = state.exhausted &&
              state.exhaustionRange !== null &&
              (currentRange === null || currentRange !== state.exhaustionRange);
            resetExhaustionState(
              state,
              boundaryChanged,
              exhaustionRangeChanged
            );
          });
        }
      }
      entry.hasObservedScrollState = true;
      entry.lastObservedVerticalTop = currentTop;
      entry.lastObservedVerticalRange = currentRange;
    });
  }

  function scrollRange(root, doc, entry) {
    const documentTarget = documentScrollingCandidate(doc);
    const isWindow = Boolean(entry && entry.kind === 'window');
    const target = isWindow ? root : entry && entry.target;
    const scrollHeight = dimension(target, 'scrollHeight');
    const clientHeight = isWindow
      ? (dimension(target, 'clientHeight') || finiteNumber(root && root.innerHeight))
      : dimension(target, 'clientHeight');
    const effectiveScrollHeight = isWindow && scrollHeight === null
      ? dimension(documentTarget, 'scrollHeight')
      : scrollHeight;
    const effectiveClientHeight = isWindow && clientHeight === null
      ? dimension(documentTarget, 'clientHeight')
      : clientHeight;
    return {
      maxTop: effectiveScrollHeight !== null && effectiveClientHeight !== null
        ? Math.max(0, effectiveScrollHeight - effectiveClientHeight)
        : null,
      viewportHeight: effectiveClientHeight
    };
  }

  function observeCurrentVerticalRange(root, doc, entry, phase) {
    const range = scrollRange(root, doc, entry);
    if (!entry) return range;

    const previous = entry.verticalRangeObserved;
    entry.verticalRangeObserved = range.maxTop;
    entry.verticalRangeKnown = range.maxTop !== null;
    if (range.maxTop === null) {
      entry.verticalRangeUnknownDuringRun = true;
    }
    if (
      previous !== null &&
      previous !== undefined &&
      range.maxTop !== null &&
      previous !== range.maxTop
    ) {
      entry.verticalRangeChangedDuringRun = true;
    }
    if (
      entry.initialVerticalRangeObserved !== null &&
      entry.initialVerticalRangeObserved <= 0 &&
      range.maxTop !== null &&
      range.maxTop > 0
    ) {
      entry.verticalRangeBecamePositive = true;
      if (
        phase &&
        Array.isArray(entry.rangeTopologyChangePhases) &&
        entry.rangeTopologyChangePhases.length < LIMITS.maxTurns &&
        entry.rangeTopologyChangePhases.indexOf(phase) === -1
      ) {
        entry.rangeTopologyChangePhases.push(phase);
      }
    }
    return range;
  }

  function observeCurrentVerticalRanges(root, doc, registry, phase) {
    (registry || []).forEach(function (entry) {
      observeCurrentVerticalRange(root, doc, entry, phase);
    });
  }

  function scrollPlan(root, doc, entry, direction) {
    if (!entry || !entry.capturedBeforeTraversal) {
      return {
        eligible: false,
        available: false,
        movementOpportunityVerified: false,
        reason: 'target-not-captured-before-traversal'
      };
    }
    if (
      !entry.original ||
      entry.original.top === null
    ) {
      entry.verticalCoordinatesUnknownDuringRun = true;
      return {
        eligible: false,
        available: false,
        movementOpportunityVerified: false,
        reason: 'original-coordinates-unknown'
      };
    }

    const current = readScrollCoordinates(root, entry);
    if (current.top === null) {
      entry.verticalCoordinatesUnknownDuringRun = true;
      return {
        eligible: false,
        available: false,
        movementOpportunityVerified: false,
        reason: 'current-vertical-coordinate-unknown'
      };
    }

    const range = observeCurrentVerticalRange(root, doc, entry, 'scroll-plan');
    if (range.maxTop === null || range.maxTop <= 0) {
      if (range.maxTop === null) entry.verticalRangeUnknownDuringRun = true;
      return {
        eligible: false,
        available: false,
        movementOpportunityVerified: false,
        reason: range.maxTop === null
          ? 'vertical-scroll-range-unknown'
          : 'vertical-scroll-range-unavailable',
        current: current,
        range: range
      };
    }
    const viewport = range.viewportHeight || finiteNumber(root && root.innerHeight) || 600;
    const step = Math.max(
      1,
      Math.min(LIMITS.maxScrollAdvancePx, Math.round(viewport * 0.8))
    );
    const desired = { top: current.top };
    let available = false;

    if (direction === 'upward' && current.top > 0) {
      desired.top = Math.max(0, current.top - step);
      available = desired.top < current.top;
    } else if (direction === 'downward' && current.top < range.maxTop) {
      desired.top = Math.min(range.maxTop, current.top + step);
      available = desired.top > current.top;
    }

    return {
      eligible: true,
      available: available,
      movementOpportunityVerified: true,
      atBoundary: !available,
      boundary: direction === 'upward' ? 'minimum' : 'maximum',
      reason: available
        ? null
        : direction === 'upward' ? 'already-at-minimum' : 'already-at-maximum',
      current: current,
      desired: desired,
      range: range,
      step: step,
      max: direction === 'upward' ? 0 : range.maxTop
    };
  }

  function writeScrollPositionRaw(root, entry, desired) {
    const target = entry && entry.kind === 'window' ? root : entry && entry.target;
    if (!target) {
      return { attempted: false, method: null, error: 'scroll-target-unavailable' };
    }

    const payload = { behavior: 'auto' };
    if (desired && desired.left !== null && desired.left !== undefined) {
      payload.left = desired.left;
    }
    if (desired && desired.top !== null && desired.top !== undefined) {
      payload.top = desired.top;
    }
    if (payload.left === undefined && payload.top === undefined) {
      return { attempted: false, method: null, error: 'scroll-coordinates-unknown' };
    }

    try {
      if (typeof target.scrollTo === 'function') {
        target.scrollTo(payload);
        return {
          attempted: true,
          method: 'explicit-container-scroll',
          requested: {
            left: payload.left === undefined ? null : payload.left,
            top: payload.top === undefined ? null : payload.top
          },
          error: null
        };
      }
    } catch (error) {
      // Fall through to numeric/direct assignment for minimal DOMs.
    }

    if (entry.kind === 'window') {
      try {
        if (typeof target.scrollTo !== 'function') {
          return { attempted: false, method: null, error: 'scroll-api-unavailable' };
        }
        const current = readScrollCoordinates(root, entry);
        const preservedLeft = payload.left === undefined
          ? current.left
          : payload.left;
        const preservedTop = payload.top === undefined
          ? current.top
          : payload.top;
        if (preservedLeft === null || preservedTop === null) {
          return {
            attempted: false,
            method: null,
            error: 'vertical-scroll-fallback-coordinate-unknown'
          };
        }
        target.scrollTo(
          preservedLeft,
          preservedTop
        );
        return {
          attempted: true,
          method: 'explicit-container-scroll-fallback',
          requested: {
            left: payload.left === undefined ? null : payload.left,
            top: payload.top === undefined ? null : payload.top
          },
          error: null
        };
      } catch (error) {
        return { attempted: true, method: null, error: 'scroll-error' };
      }
    }

    try {
      if (payload.left !== undefined) target.scrollLeft = payload.left;
      if (payload.top !== undefined) target.scrollTop = payload.top;
      return {
        attempted: true,
        method: 'explicit-container-assignment',
        requested: {
          left: payload.left === undefined ? null : payload.left,
          top: payload.top === undefined ? null : payload.top
        },
        error: null
      };
    } catch (error) {
      return { attempted: true, method: null, error: 'scroll-error' };
    }
  }

  function verifyWrittenVerticalPosition(root, entry, result, requestedTop) {
    if (
      !result ||
      !result.attempted ||
      requestedTop === null ||
      requestedTop === undefined
    ) {
      return result;
    }
    const actual = readScrollCoordinates(root, entry);
    const positionMismatch =
      actual.top === null ||
      actual.top !== requestedTop;
    if (positionMismatch) {
      return Object.assign({}, result, {
        error: 'scroll-write-position-mismatch',
        positionMismatch: true,
        positionVerified: false,
        actualTop: actual.top
      });
    }
    return Object.assign({}, result, {
      positionMismatch: false,
      positionVerified: true,
      actualTop: actual.top
    });
  }

  function writeScrollPosition(root, entry, desired) {
    const result = writeScrollPositionRaw(root, entry, desired);
    return verifyWrittenVerticalPosition(
      root,
      entry,
      result,
      desired && desired.top
    );
  }

  function writeVerticalScrollPositionRaw(root, entry, top) {
    if (top === null || top === undefined) {
      return {
        attempted: false,
        method: null,
        error: 'vertical-scroll-coordinate-unknown'
      };
    }
    const target = entry && entry.kind === 'window'
      ? root
      : entry && entry.target;
    if (!target) {
      return {
        attempted: false,
        method: null,
        error: 'scroll-target-unavailable'
      };
    }
    try {
      if (typeof target.scrollTo === 'function') {
        target.scrollTo({ behavior: 'auto', top: top });
        return {
          attempted: true,
          method: 'explicit-vertical-container-scroll',
          requested: { top: top },
          error: null
        };
      }
    } catch (error) {
      // Fall through to element-only vertical assignment. A window fallback
      // must not pass a horizontal coordinate during traversal.
    }
    if (entry.kind === 'window') {
      return {
        attempted: false,
        method: null,
        error: 'vertical-scroll-api-unavailable'
      };
    }
    try {
      target.scrollTop = top;
      return {
        attempted: true,
        method: 'explicit-vertical-container-assignment',
        requested: { top: top },
        error: null
      };
    } catch (error) {
      return { attempted: true, method: null, error: 'scroll-error' };
    }
  }

  function writeVerticalScrollPosition(root, entry, top) {
    const result = writeVerticalScrollPositionRaw(root, entry, top);
    return verifyWrittenVerticalPosition(root, entry, result, top);
  }

  function entryHasObservableOriginal(entry) {
    return Boolean(
      entry &&
      entry.capturedBeforeTraversal &&
      entry.original &&
      entry.original.top !== null &&
      entry.connectedBeforeTraversal !== false &&
      entry.verticalRangeObserved !== null &&
      entry.verticalRangeObserved > 0
    );
  }

  function directionStateFor(entry, direction) {
    if (!entry.directionState) {
      entry.directionState = {
        upward: createTargetDirectionState(),
        downward: createTargetDirectionState()
      };
    }
    return entry.directionState[direction];
  }

  function movementCandidates(root, doc, registry) {
    const elements = (registry || []).filter(function (entry) {
      return entry.kind === 'element';
    });
    const documentEntry = (registry || []).find(function (entry) {
      return entry.kind === 'document';
    });
    const windowEntry = (registry || []).find(function (entry) {
      return entry.kind === 'window';
    });

    // Numeric equality is not proof that document and window share a scroll
    // surface. Keep both independently probeable; callers may report their
    // relationship only after controlled evidence establishes coupling.
    [documentEntry, windowEntry].forEach(function (entry) {
      if (!entry) return;
      entry.duplicateOf = null;
      ['upward', 'downward'].forEach(function (direction) {
        const state = directionStateFor(entry, direction);
        state.accounted = false;
        state.accountedBy = null;
      });
    });
    if (documentEntry) elements.push(documentEntry);
    if (windowEntry) elements.push(windowEntry);
    return elements;
  }

  function advanceScrollPosition(root, doc, registry, direction) {
    const before = scrollOffsets(registry, root);
    const candidates = movementCandidates(root, doc, registry);
    const initialHazard = checkCapturedTargetConnectivity(
      doc,
      registry,
      'before-move'
    );
    if (initialHazard) {
      return {
        attempted: false,
        direction: direction,
        method: 'explicit-container-scroll',
        targetKey: initialHazard.targetKey,
        requested: null,
        error: initialHazard.reason,
        reason: initialHazard.reason,
        directionExhausted: false,
        movementOpportunityVerified: false,
        restorationHazard: initialHazard,
        before: before
      };
    }

    for (const entry of candidates) {
      const targetState = directionStateFor(entry, direction);
      if (targetState.accounted) continue;
      if (targetState.exhausted) {
        const currentCoordinates = readScrollCoordinates(root, entry);
        const reopenedRange = observeCurrentVerticalRange(
          root,
          doc,
          entry,
          'reopen-exhausted-target'
        );
        const boundaryChanged =
          targetState.exhaustionTop !== null &&
          (currentCoordinates.top === null ||
            currentCoordinates.top !== targetState.exhaustionTop);
        const rangeChanged =
          reopenedRange.maxTop !== null &&
          targetState.exhaustionRange !== null &&
          reopenedRange.maxTop !== targetState.exhaustionRange;
        if (
          boundaryChanged ||
          rangeChanged
        ) {
          resetExhaustionState(targetState, boundaryChanged, rangeChanged);
        } else {
          continue;
        }
      }
      targetState.probeCount++;
      const plan = scrollPlan(root, doc, entry, direction);
      if (plan.range && plan.range.maxTop !== null) {
        targetState.rangeAtLastProbe = plan.range.maxTop;
        if (plan.range.maxTop > 0) {
          targetState.positiveRangeProbed = true;
        }
      }
      if (!plan.eligible) {
        targetState.probed = true;
        targetState.ineligibleReason = plan.reason;
        continue;
      }
      targetState.probed = true;
      targetState.eligible = true;
      targetState.movementOpportunityVerified =
        targetState.movementOpportunityVerified ||
        Boolean(plan.movementOpportunityVerified);
      if (!plan.available) {
        targetState.exhausted = true;
        targetState.boundary = true;
        targetState.reprobePending = false;
        targetState.exhaustionRange = plan.range && plan.range.maxTop;
        targetState.exhaustionTop = plan.current && plan.current.top;
        continue;
      }

      const write = writeVerticalScrollPosition(root, entry, plan.desired.top);
      const actualAfterWrite = readScrollCoordinates(root, entry);
      const positionMismatch = Boolean(
        write.attempted &&
        (
          actualAfterWrite.top === null ||
          actualAfterWrite.top !== plan.desired.top
        )
      );
      const writeError = positionMismatch
        ? 'scroll-write-position-mismatch'
        : write.error;
      const writeSucceeded = Boolean(write.attempted && !writeError);
      return {
        attempted: writeSucceeded,
        writeAttempted: write.attempted,
        writeError: writeError,
        writePositionMismatch: positionMismatch,
        direction: direction,
        method: write.method,
        targetKey: entry.key,
        requested: write.requested || {
          top: plan.desired.top
        },
        actualTop: actualAfterWrite.top,
        positionVerified: writeSucceeded,
        error: writeError,
        reason: writeError || null,
        directionExhausted: false,
        movementOpportunityVerified: plan.movementOpportunityVerified,
        before: before
      };
    }

    const eligibleEntries = candidates.filter(function (entry) {
      return directionStateFor(entry, direction).eligible;
    });
    const allCandidatesAccounted = candidates.length > 0 &&
      candidates.every(function (entry) {
        const state = directionStateFor(entry, direction);
        const currentRange = entry.verticalRangeObserved;
        return state.exhausted ||
          state.accounted ||
          (
            state.probed &&
            entry.initialVerticalRangeObserved !== null &&
            entry.initialVerticalRangeObserved <= 0 &&
            (
              currentRange === null ||
              currentRange <= 0 ||
              state.positiveRangeProbed
            )
          );
      });
    const directionExhausted = eligibleEntries.length > 0 &&
      allCandidatesAccounted &&
      eligibleEntries.every(function (entry) {
        return directionStateFor(entry, direction).exhausted;
      });
    const movementOpportunityVerified = eligibleEntries.some(function (entry) {
      return directionStateFor(entry, direction).movementOpportunityVerified;
    });

    return {
      attempted: false,
      direction: direction,
      method: 'explicit-container-scroll',
      targetKey: null,
      requested: null,
      error: directionExhausted
        ? 'all-vertical-targets-exhausted'
        : 'vertical-movement-unavailable',
      reason: directionExhausted
        ? 'all-vertical-targets-exhausted'
        : 'vertical-movement-unavailable',
      directionExhausted: directionExhausted,
      writeAttempted: false,
      writeError: null,
      movementOpportunityVerified: movementOpportunityVerified,
      allCandidatesAccounted: allCandidatesAccounted,
      before: before
    };
  }

  function pageClock(root) {
    return function () {
      try {
        if (root && root.performance && typeof root.performance.now === 'function') {
          const value = finiteNumber(root.performance.now());
          if (value !== null) return value;
        }
      } catch (error) {
        // Use the local clock when the page clock is unavailable.
      }
      return Date.now();
    };
  }

  function waitForSettle(root, milliseconds, deadline, clock) {
    const remaining = Math.max(0, deadline - clock());
    const wait = Math.min(milliseconds, remaining);
    if (wait <= 0) {
      return Promise.resolve({
        waitedMs: 0,
        completed: false,
        reason: 'deadline'
      });
    }

    return new Promise(function (resolve, reject) {
      const timer = root && typeof root.setTimeout === 'function'
        ? root.setTimeout.bind(root)
        : (typeof setTimeout === 'function' ? setTimeout : null);
      if (!timer) {
        resolve({
          waitedMs: 0,
          completed: false,
          reason: 'timer-unavailable'
        });
        return;
      }
      try {
        const waitStartedAt = clock();
        timer(function () {
          const finishedAt = clock();
          const completed = finishedAt <= deadline;
          resolve({
            requestedMs: wait,
            waitedMs: Math.max(0, finishedAt - waitStartedAt),
            completed: completed,
            reason: completed ? null : 'deadline'
          });
        }, wait);
      } catch (error) {
        reject(error);
      }
    });
  }

  function classifyObservation(input) {
    const isConnectedBefore = Boolean(input && input.isConnectedBefore);
    const isConnectedAfter = Boolean(input && input.isConnectedAfter);
    const beforeQuery = input && input.freshQueryBefore;
    const afterQuery = input && input.freshQueryAfter;
    const beforeUnique = Boolean(beforeQuery && beforeQuery.unique);
    const afterUnique = Boolean(afterQuery && afterQuery.unique);
    const originalAfterDescription = input && input.originalAfterDescription;
    const beforeIdentityKey = input && input.beforeIdentityKey;
    const identityRekeyed = Boolean(
      input && input.identityRekeyed
    ) || Boolean(
      isConnectedAfter &&
      beforeIdentityKey !== null &&
      beforeIdentityKey !== undefined &&
      originalAfterDescription &&
      originalAfterDescription.internalKey !== beforeIdentityKey
    );
    // A zero-match selector remains indeterminate unless connectivity proves
    // the original node was actually unmounted and its alternate identity
    // was unique before the controlled move. A connected node with a changed
    // stable attribute must never be treated as a confident replacement.
    const missingFromConfirmedUnmount = Boolean(
      !afterUnique &&
      afterQuery &&
      afterQuery.matchCount === 0 &&
      !afterQuery.queryError &&
      input &&
      input.alternateIdentityUniqueBefore &&
      !isConnectedAfter
    );
    const indeterminate = identityRekeyed ||
      ((!beforeUnique || !afterUnique) && !missingFromConfirmedUnmount);
    const afterMatchCount = afterQuery && afterQuery.matchCount;
    return {
      stale: !isConnectedBefore || !isConnectedAfter,
      replaced: !indeterminate && !afterQuery.sameNode,
      missing: Boolean(
        !afterUnique &&
        afterQuery &&
        afterQuery.matchCount === 0 &&
        !afterQuery.queryError
      ),
      recovered: !indeterminate && !isConnectedBefore && afterUnique,
      indeterminate: indeterminate,
      indeterminateReason: indeterminate
        ? identityRekeyed
          ? 'identity-rekeyed'
          : (afterQuery && afterQuery.reason) ||
          (beforeQuery && beforeQuery.reason) ||
          'selector-indeterminate'
        : null,
      identityRekeyed: identityRekeyed,
      alternateIdentityBacked: missingFromConfirmedUnmount,
      postScrollMatchCount: afterMatchCount
    };
  }

  function publicObservationLabel(value, index) {
    if (typeof value === 'string' && /^turn-\d{3,}$/.test(value)) return value;
    return 'turn-' + String(index + 1).padStart(4, '0');
  }

  function summarizeObservations(observations) {
    const groups = {
      stale: [],
      replaced: [],
      missing: [],
      recovered: [],
      indeterminate: []
    };
    (observations || []).forEach(function (observation, index) {
      const status = observation && observation.status;
      const label = publicObservationLabel(observation && observation.id, index);
      Object.keys(groups).forEach(function (name) {
        if (status && status[name]) groups[name].push(label);
      });
    });
    const groupReport = function (name) {
      return {
        count: groups[name].length,
        ids: groups[name]
      };
    };
    return {
      observedTurnCount: (observations || []).length,
      stale: groupReport('stale'),
      replaced: groupReport('replaced'),
      missing: groupReport('missing'),
      recovered: groupReport('recovered'),
      indeterminate: groupReport('indeterminate'),
      definitions: {
        stale: 'the original node was disconnected before or after scrolling',
        replaced: 'both selector checks were unique and the post-scroll node differed',
        missing: 'the post-scroll stable selector had zero matches; it is also indeterminate',
        recovered: 'the original node was disconnected and a unique post-scroll match was found',
        indeterminate: 'a stable selector had zero matches, multiple matches, no selector, or a query error'
      }
    };
  }

  function publicScrollState(entry, root) {
    const current = readScrollCoordinates(root, entry);
    return {
      key: entry.key,
      kind: entry.kind,
      capturePhase: entry.capturePhase,
      capturedBeforeTraversal: entry.capturedBeforeTraversal,
      descriptor: entry.descriptor,
      original: entry.original,
      current: current
    };
  }

  function restoreOne(root, doc, entry) {
    const original = entry && entry.original;
    if (entry && entry.kind !== 'window' && !targetConnectivity(doc, entry).valid) {
      return {
        attempted: false,
        method: null,
        error: entry.kind === 'document'
          ? 'captured-document-scroll-target-replaced'
          : 'captured-scroll-target-disconnected'
      };
    }
    if (!original || (original.left === null && original.top === null)) {
      return {
        attempted: false,
        method: null,
        error: 'original-coordinates-unknown'
      };
    }
    const result = writeScrollPosition(root, entry, {
      left: original.left,
      top: original.top
    });
    return {
      attempted: result.attempted,
      method: result.method,
      error: result.error
    };
  }

  function restoreAllScrollStates(root, doc, registry) {
    const attempts = [];
    const errors = [];
    // Restore outer/page state first, then inner conversation ancestors.
    for (let index = registry.length - 1; index >= 0; index--) {
      const entry = registry[index];
      let result;
      try {
        result = restoreOne(root, doc, entry);
      } catch (error) {
        result = { attempted: true, method: null, error: 'restore-error' };
      }
      if (result.error) errors.push(entry.key + ':' + result.error);
      attempts.push({
        key: entry.key,
        kind: entry.kind,
        attempted: result.attempted,
        method: result.method || null,
        error: result.error || null
      });
    }
    return { attempts: attempts, errors: errors };
  }

  function verifyAxis(original, current) {
    const observable = original !== null && current !== null;
    return {
      original: original,
      current: current,
      observable: observable,
      equal: observable && original === current
    };
  }

  function verifyRestoration(root, doc, registry, attempts, settleComplete, hazard) {
    const attemptByKey = new Map((attempts || []).map(function (attempt) {
      return [attempt.key, attempt];
    }));
    let verificationComplete = Boolean(settleComplete);
    let restored = Boolean(settleComplete);
    const states = registry.map(function (entry) {
      const current = readScrollCoordinates(root, entry);
      const left = verifyAxis(entry.original.left, current.left);
      const top = verifyAxis(entry.original.top, current.top);
      const attempt = attemptByKey.get(entry.key);
      const connectivity = targetConnectivity(doc, entry);
      const connectedAtVerification = connectivity.valid;
      if (entry.connectivity) {
        entry.connectivity.final = connectedAtVerification;
        entry.connectivity.isConnectedFinal = connectivity.isConnected;
        entry.connectivity.activeDocumentTargetFinal =
          connectivity.activeDocumentTarget;
      }
      const entryComplete =
        entry.capturedBeforeTraversal &&
        entry.connectedBeforeTraversal !== false &&
        connectedAtVerification &&
        left.observable &&
        top.observable &&
        !(hazard && hazard.targetKey === entry.key) &&
        Boolean(attempt && attempt.attempted && !attempt.error);
      const entryRestored = entryComplete && left.equal && top.equal;
      if (!entryComplete) verificationComplete = false;
      if (!entryRestored) restored = false;
      return {
        key: entry.key,
        kind: entry.kind,
        capturedBeforeTraversal: entry.capturedBeforeTraversal,
        connectedBeforeTraversal: entry.connectedBeforeTraversal !== false,
        connectedAtVerification: connectedAtVerification,
        isConnectedAtVerification: connectivity.isConnected,
        activeDocumentTargetAtVerification: connectivity.activeDocumentTarget,
        left: left,
        top: top,
        verificationComplete: entryComplete,
        restored: entryRestored,
        restoreError: attempt ? attempt.error : 'restore-not-attempted'
      };
    });
    if (hazard) {
      verificationComplete = false;
      restored = false;
    }
    return {
      verificationComplete: verificationComplete,
      restored: restored,
      states: states
    };
  }

  function noteCensusOverflow(census, key) {
    if (!census || !key) return;
    census.capacityExceeded = true;
    if (census.overflowKeys && census.overflowKeys.has(key)) return;
    if (census.overflowKeys && census.overflowKeys.size < LIMITS.maxTurns) {
      census.overflowKeys.add(key);
      census.overflowCount++;
      return;
    }
    census.overflowCount = LIMITS.maxTurns + 1;
    census.overflowCountCapped = true;
  }

  function incrementBoundedCensus(census, countField, cappedField, amount) {
    if (!census || !amount || amount < 0) return;
    const current = typeof census[countField] === 'number'
      ? census[countField]
      : 0;
    const next = current + amount;
    census[countField] = Math.min(next, LIMITS.maxTurns + 1);
    if (next > LIMITS.maxTurns) census[cappedField] = true;
  }

  function noteCensusPhase(phases, phase) {
    if (
      !phase ||
      !Array.isArray(phases) ||
      phases.indexOf(phase) !== -1 ||
      phases.length >= LIMITS.maxTurns
    ) {
      return;
    }
    phases.push(phase);
  }

  function noteMountedIdentityUncertainty(
    census,
    phase,
    identitylessCount,
    collisionCount
  ) {
    const total = identitylessCount + collisionCount;
    if (!census || total <= 0) return;

    census.identityIndeterminate = true;
    census.indeterminateMountedRowsPresent = true;
    incrementBoundedCensus(
      census,
      'indeterminateMountedRowCount',
      'indeterminateMountedRowCountCapped',
      total
    );
    noteCensusPhase(census.indeterminateMountedRowPhases, phase);

    if (identitylessCount > 0) {
      census.identitylessMountedRowsPresent = true;
      incrementBoundedCensus(
        census,
        'identitylessMountedRowCount',
        'identitylessMountedRowCountCapped',
        identitylessCount
      );
      noteCensusPhase(census.identitylessMountedRowPhases, phase);
    }

    if (collisionCount > 0) {
      census.stableIdentityCollisionPresent = true;
      incrementBoundedCensus(
        census,
        'stableIdentityCollisionCount',
        'stableIdentityCollisionCountCapped',
        collisionCount
      );
      noteCensusPhase(census.stableIdentityCollisionPhases, phase);
    }
  }

  function noteMountedSelectorUncertainty(census, phase, count) {
    if (!census || count <= 0) return;
    census.identityIndeterminate = true;
    census.mountedSelectorUncertaintyPresent = true;
    census.selectorIndeterminateMountedRowsPresent = true;
    incrementBoundedCensus(
      census,
      'mountedSelectorUncertaintyCount',
      'mountedSelectorUncertaintyCountCapped',
      count
    );
    incrementBoundedCensus(
      census,
      'selectorIndeterminateMountedRowCount',
      'selectorIndeterminateMountedRowCountCapped',
      count
    );
    noteCensusPhase(census.mountedSelectorUncertaintyPhases, phase);
    noteCensusPhase(census.selectorIndeterminateMountedRowPhases, phase);
  }

  function noteIdentityRekey(census, phase) {
    if (!census) return;
    census.identityRekeyedPresent = true;
    incrementBoundedCensus(
      census,
      'identityRekeyedCount',
      'identityRekeyedCountCapped',
      1
    );
    noteCensusPhase(census.identityRekeyedPhases, phase);
  }

  function captureTraversalEndEvidence(root, doc, registry) {
    noteUnexpectedScrollStateChanges(
      root,
      doc,
      registry,
      { scrollOffsets: scrollOffsets(registry, root) }
    );
    (registry || []).forEach(function (entry) {
      if (!entry) return;
      const coordinates = readScrollCoordinates(root, entry);
      const range = observeCurrentVerticalRange(
        root,
        doc,
        entry,
        'traversal-end'
      );
      entry.traversalEndTop = coordinates.top;
      entry.traversalEndRange = range.maxTop;
    });
  }

  function recordMountedEvidence(
    snapshot,
    initialKeys,
    knownKeys,
    nodeByKey,
    newlyMounted,
    recycled,
    census,
    phase,
    nodeIdentityByRef
  ) {
    const counts = new Map();
    const rows = snapshot && Array.isArray(snapshot.rows)
      ? snapshot.rows
      : [];
    let identitylessCount = 0;
    rows.forEach(function (row) {
      if (row.internalKey) {
        counts.set(row.internalKey, (counts.get(row.internalKey) || 0) + 1);
      } else {
        identitylessCount++;
      }
    });
    let collisionCount = 0;
    counts.forEach(function (count) {
      if (count > 1) collisionCount += count;
    });
    const selectorUncertaintyCount = rows.filter(function (row) {
      return !row || row.stableSelectorIndeterminate !== false;
    }).length;
    noteMountedIdentityUncertainty(
      census,
      phase,
      identitylessCount,
      collisionCount
    );
    noteMountedSelectorUncertainty(
      census,
      phase,
      selectorUncertaintyCount
    );
    rows.forEach(function (row) {
      if (
        nodeIdentityByRef &&
        row &&
        row.element &&
        (typeof row.element === 'object' || typeof row.element === 'function')
      ) {
        if (
          nodeIdentityByRef.has(row.element) &&
          nodeIdentityByRef.get(row.element) !== row.internalKey
        ) {
          noteIdentityRekey(census, phase);
        }
        nodeIdentityByRef.set(row.element, row.internalKey);
      }
      const key = row.internalKey;
      if (!key || counts.get(key) !== 1) return;
      if (!knownKeys.has(key)) {
        if (knownKeys.size >= LIMITS.maxTurns) {
          noteCensusOverflow(census, key);
          return;
        }
        knownKeys.add(key);
        if (!initialKeys.has(key)) newlyMounted.add(key);
      } else if (nodeByKey.has(key) && nodeByKey.get(key) !== row.element) {
        // A same-identity node replacement is reference-only drift until a
        // separate stable-identity membership change proves virtualization.
        // Do not count it as recycled evidence here.
      }
      nodeByKey.set(key, row.element);
    });
  }

  function boundedLabels(keys, labels) {
    return Array.from(keys)
      .slice(0, LIMITS.maxTurns)
      .map(function (key) { return labels.labelForKey(key); });
  }

  function createDirectionEvidence() {
    return {
      status: 'not-probed',
      probes: 0,
      movementAttempted: false,
      movementOpportunityVerified: false,
      movementOccurred: false,
      mountedWindowChanged: false,
      substantiveMountedWindowChanged: false,
      orderDrift: false,
      referenceOnlyDrift: false,
      scrollPositionChanged: false,
      newlyMountedIds: [],
      newlyMountedOlderIds: [],
      replacedOrRecycledIds: [],
      unavailableReason: null,
      exhausted: false,
      verifiedExhaustion: false
    };
  }

  function finalizeDirectionEvidence(state, direction, labels, newKeys, recycledKeys) {
    state.newlyMountedIds = boundedLabels(newKeys, labels);
    state.newlyMountedOlderIds = direction === 'upward'
      ? state.newlyMountedIds.slice()
      : [];
    state.replacedOrRecycledIds = boundedLabels(recycledKeys, labels);

    if (state.status === 'restoration-hazard') {
      state.exhausted = false;
      state.verifiedExhaustion = false;
    } else if (state.status === 'write-hazard') {
      state.exhausted = false;
      state.verifiedExhaustion = false;
    } else if (state.status === 'unavailable') {
      state.status = 'unavailable';
    } else if (state.status === 'not-probed') {
      state.status = 'not-probed';
    } else if (
      state.movementOccurred &&
      !state.mountedWindowChanged &&
      state.newlyMountedIds.length === 0 &&
      state.replacedOrRecycledIds.length === 0
    ) {
      state.status = 'moved-no-window-change';
    } else if (state.newlyMountedOlderIds.length > 0) {
      state.status = 'newly-mounted-older-ids-discovered';
    } else if (state.exhausted) {
      state.status = 'exhausted';
    } else if (state.movementOccurred || state.mountedWindowChanged) {
      state.status = 'movement-observed';
    } else if (!state.movementAttempted) {
      state.status = 'unavailable';
    }
  }

  function assessTraversalTargets(
    root,
    doc,
    registry,
    lateTargets,
    noInitialMountedTurns,
    windowTruncationPhases,
    transientEmptyPhases,
    initialDiscoveryIssuePhases,
    finalWindowIssuePhases,
    windowQueryErrorPhases,
    windowCountUnknownPhases,
    census,
    discoveryState
  ) {
    const reasons = [];
    const lateTargetKeys = (lateTargets || []).map(function (entry) {
      return entry.key;
    });
    const unknownRangeTargetKeys = [];
    const unknownCoordinateTargetKeys = [];
    const conversationTopologyTargetKeys = [];
    const unprobedTargetKeys = {
      upward: [],
      downward: []
    };
    const ineligibleTargetKeys = {
      upward: [],
      downward: []
    };
    const rangeChangedTargetKeys = {
      upward: [],
      downward: []
    };
    const verticalRangeChangedDuringRunTargetKeys = [];
    const rangeTopologyChangedTargetKeys = [];
    const rangeTopologyChangeUnprobedTargetKeys = {
      upward: [],
      downward: []
    };

    function addReason(reason) {
      if (reasons.indexOf(reason) === -1) reasons.push(reason);
    }

    if (lateTargetKeys.length > 0) {
      addReason('late-scroll-targets-present');
    }
    if (noInitialMountedTurns) {
      addReason('no-initial-mounted-turns');
    }
    if (windowTruncationPhases && windowTruncationPhases.length > 0) {
      addReason('mounted-window-truncated');
    }
    if (transientEmptyPhases && transientEmptyPhases.length > 0) {
      addReason('transient-empty-window');
    }
    if (initialDiscoveryIssuePhases && initialDiscoveryIssuePhases.length > 0) {
      addReason('initial-discovery-snapshot-invalid');
      initialDiscoveryIssuePhases.forEach(function (issue) {
        if (issue.endsWith(':truncated')) addReason('initial-discovery-truncated');
        if (issue.endsWith(':empty')) addReason('initial-discovery-empty');
        if (issue.endsWith(':query-error')) addReason('initial-discovery-query-error');
      });
    }
    if (finalWindowIssuePhases && finalWindowIssuePhases.length > 0) {
      addReason('final-window-invalid');
      finalWindowIssuePhases.forEach(function (issue) {
        if (issue.endsWith(':truncated')) addReason('final-window-truncated');
        if (issue.endsWith(':empty')) addReason('final-window-empty');
        if (issue.endsWith(':query-error')) addReason('final-window-query-error');
      });
    }
    if (windowQueryErrorPhases && windowQueryErrorPhases.length > 0) {
      addReason('window-query-error');
    }
    if (windowCountUnknownPhases && windowCountUnknownPhases.length > 0) {
      addReason('mounted-window-count-unknown');
    }
    if (census && census.capacityExceeded) {
      addReason('stable-identity-census-overflow');
    }
    if (census && census.indeterminateMountedRowsPresent) {
      addReason('mounted-row-identity-indeterminate');
    }
    if (census && census.mountedSelectorUncertaintyPresent) {
      addReason('mounted-row-selector-indeterminate');
      addReason('selector-indeterminacy-present');
    }
    if (census && census.stableIdentityCollisionPresent) {
      addReason('stable-identity-collision-present');
    }
    if (census && census.identityRekeyedPresent) {
      addReason('identity-rekeyed-during-run');
    }
    if (census && census.orderDriftPresent) {
      addReason('mounted-window-order-drift');
    }
    if (census && census.referenceOnlyDriftPresent) {
      addReason('same-identity-reference-drift');
    }
    if (census && census.finalWindowDriftPresent) {
      addReason('final-window-drift');
    }
    if (census && census.finalWindowVsInitialDriftPresent) {
      addReason('final-window-drift-vs-initial');
    }
    if (census && census.finalWindowVsPreviousDriftPresent) {
      addReason('final-window-drift-vs-previous');
    }
    if (discoveryState && discoveryState.discoveryTruncated) {
      if (discoveryState.ancestorCapReached) {
        addReason('ancestor-cap-reached');
      }
    }
    if (discoveryState && discoveryState.targetRegistryCapReached) {
      addReason('target-registry-cap-reached');
    }
    if (discoveryState && discoveryState.initialDiscoveryWindowDrift) {
      addReason('initial-discovery-window-drift');
    }

    (registry || []).forEach(function (entry) {
      if (!entry) return;
      const key = entry.key;
      const initialRange = entry.initialVerticalRangeObserved;
      const currentRange = observeCurrentVerticalRange(
        root,
        doc,
        entry,
        'final-assessment'
      ).maxTop;
      const originalTopKnown = Boolean(entry.original && entry.original.top !== null);
      const currentTopKnown = readScrollCoordinates(root, entry).top !== null;

      if (!originalTopKnown || !currentTopKnown || entry.verticalCoordinatesUnknownDuringRun) {
        unknownCoordinateTargetKeys.push(key);
        addReason('pre-captured-target-vertical-coordinates-unknown');
      }
      if (initialRange === null || currentRange === null || entry.verticalRangeUnknownDuringRun) {
        unknownRangeTargetKeys.push(key);
        addReason('pre-captured-target-vertical-range-unknown');
      }
      if (
        entry.conversationRelevant &&
        initialRange !== null &&
        initialRange <= 0 &&
        (
          (
            entry.descriptor &&
            entry.descriptor.scrollWidth !== null &&
            entry.descriptor.clientWidth !== null &&
            entry.descriptor.scrollWidth > entry.descriptor.clientWidth + 1
          ) ||
          /auto|scroll|overlay/.test(
            String(entry.descriptor && entry.descriptor.overflowX || '').toLowerCase()
          )
        )
      ) {
        conversationTopologyTargetKeys.push(key);
        addReason('conversation-vertical-topology-unobservable');
      }

      const rangeTopologyChanged = Boolean(entry.verticalRangeBecamePositive);
      if (rangeTopologyChanged) {
        rangeTopologyChangedTargetKeys.push(key);
      }
      const rangeChangedAfterExhaustion = Boolean(
        entry.directionState &&
        ['upward', 'downward'].some(function (direction) {
          const state = directionStateFor(entry, direction);
          return state.rangeChangedAfterExhaustion;
        })
      );
      if (entry.verticalRangeChangedDuringRun || rangeChangedAfterExhaustion) {
        verticalRangeChangedDuringRunTargetKeys.push(key);
        addReason('vertical-range-changed-during-run');
      }
      if (entry.duplicateOf) return;
      if (
        initialRange === null ||
        !originalTopKnown ||
        (initialRange <= 0 && !rangeTopologyChanged)
      ) return;

      ['upward', 'downward'].forEach(function (direction) {
        const state = directionStateFor(entry, direction);
        const currentDirectionRange = currentRange;
        const currentDirectionTop = entry.traversalEndTop !== undefined
          ? entry.traversalEndTop
          : readScrollCoordinates(root, entry).top;
        if (rangeTopologyChanged && !state.positiveRangeProbed && !state.accounted) {
          rangeTopologyChangeUnprobedTargetKeys[direction].push(key);
          addReason('vertical-range-topology-changed-unprobed');
        }
        if (
          state.exhausted &&
          state.exhaustionRange !== null &&
          currentDirectionRange !== null &&
          currentDirectionRange !== state.exhaustionRange
        ) {
          rangeChangedTargetKeys[direction].push(key);
          addReason('vertical-range-changed-after-exhaustion-' + direction);
        }
        if (state.rangeChangedAfterExhaustion) {
          if (rangeChangedTargetKeys[direction].indexOf(key) === -1) {
            rangeChangedTargetKeys[direction].push(key);
          }
          addReason('vertical-range-changed-during-run');
        }
        if (state.reprobePending) {
          addReason('vertical-boundary-reset-after-exhaustion-' + direction);
        }
        if (
          state.exhausted &&
          state.exhaustionTop !== null &&
          (currentDirectionTop === null ||
            currentDirectionTop !== state.exhaustionTop)
        ) {
          // A controlled move of this same target is expected while probing
          // the opposite direction. A move caused by another target (or an
          // unaccounted external change) invalidates the boundary evidence.
          if (entry.lastVerticalMoveSourceKey !== entry.key) {
            state.boundaryChangedAfterExhaustion = true;
            addReason('vertical-boundary-reset-after-exhaustion-' + direction);
          }
        }
        if (!state.probed && !state.accounted) {
          unprobedTargetKeys[direction].push(key);
          addReason('eligible-target-left-unprobed-' + direction);
        } else if (state.probed && !state.eligible && !state.accounted) {
          ineligibleTargetKeys[direction].push(key);
          addReason('eligible-target-became-unavailable-' + direction);
        }
      });
    });

    return {
      valid: reasons.length === 0,
      reasons: reasons,
      lateTargetKeys: lateTargetKeys,
      unknownRangeTargetKeys: unknownRangeTargetKeys,
      unknownCoordinateTargetKeys: unknownCoordinateTargetKeys,
      conversationTopologyTargetKeys: conversationTopologyTargetKeys,
      unprobedTargetKeys: unprobedTargetKeys,
      ineligibleTargetKeys: ineligibleTargetKeys,
      rangeChangedTargetKeys: rangeChangedTargetKeys,
      verticalRangeChangedDuringRunTargetKeys:
        verticalRangeChangedDuringRunTargetKeys,
      rangeTopologyChangedTargetKeys: rangeTopologyChangedTargetKeys,
      rangeTopologyChangeUnprobedTargetKeys:
        rangeTopologyChangeUnprobedTargetKeys,
      discoveryTruncated: Boolean(
        discoveryState && discoveryState.discoveryTruncated
      ),
      ancestorCapReached: Boolean(
        discoveryState && discoveryState.ancestorCapReached
      ),
      targetRegistryCapReached: Boolean(
        discoveryState && discoveryState.targetRegistryCapReached
      ),
      discoveryTruncationPhases: discoveryState &&
        Array.isArray(discoveryState.phases)
        ? discoveryState.phases.slice()
        : [],
      windowTruncationPhases: (windowTruncationPhases || []).slice(),
      transientEmptyPhases: (transientEmptyPhases || []).slice(),
      initialDiscoveryIssuePhases: (initialDiscoveryIssuePhases || []).slice(),
      finalWindowIssuePhases: (finalWindowIssuePhases || []).slice(),
      windowQueryErrorPhases: (windowQueryErrorPhases || []).slice(),
      windowCountUnknownPhases: (windowCountUnknownPhases || []).slice(),
      censusCapacityExceeded: Boolean(census && census.capacityExceeded),
      censusOverflowCount: census ? census.overflowCount : 0,
      indeterminateMountedRowsPresent: Boolean(
        census && census.indeterminateMountedRowsPresent
      ),
      indeterminateMountedRowCount: census
        ? census.indeterminateMountedRowCount
        : 0,
      indeterminateMountedRowPhases: census &&
        Array.isArray(census.indeterminateMountedRowPhases)
        ? census.indeterminateMountedRowPhases.slice()
        : [],
      mountedSelectorUncertaintyPresent: Boolean(
        census && census.mountedSelectorUncertaintyPresent
      ),
      mountedSelectorUncertaintyCount: census
        ? census.mountedSelectorUncertaintyCount
        : 0,
      mountedSelectorUncertaintyPhases: census &&
        Array.isArray(census.mountedSelectorUncertaintyPhases)
        ? census.mountedSelectorUncertaintyPhases.slice()
        : [],
      selectorIndeterminateMountedRowsPresent: Boolean(
        census && census.selectorIndeterminateMountedRowsPresent
      ),
      selectorIndeterminateMountedRowCount: census
        ? census.selectorIndeterminateMountedRowCount
        : 0,
      selectorIndeterminateMountedRowPhases: census &&
        Array.isArray(census.selectorIndeterminateMountedRowPhases)
        ? census.selectorIndeterminateMountedRowPhases.slice()
        : [],
      identitylessMountedRowsPresent: Boolean(
        census && census.identitylessMountedRowsPresent
      ),
      identitylessMountedRowCount: census
        ? census.identitylessMountedRowCount
        : 0,
      identitylessMountedRowPhases: census &&
        Array.isArray(census.identitylessMountedRowPhases)
        ? census.identitylessMountedRowPhases.slice()
        : [],
      stableIdentityCollisionPresent: Boolean(
        census && census.stableIdentityCollisionPresent
      ),
      stableIdentityCollisionCount: census
        ? census.stableIdentityCollisionCount
        : 0,
      stableIdentityCollisionPhases: census &&
        Array.isArray(census.stableIdentityCollisionPhases)
        ? census.stableIdentityCollisionPhases.slice()
        : [],
      identityRekeyedPresent: Boolean(
        census && census.identityRekeyedPresent
      ),
      identityRekeyedCount: census
        ? census.identityRekeyedCount
        : 0,
      identityRekeyedPhases: census &&
        Array.isArray(census.identityRekeyedPhases)
        ? census.identityRekeyedPhases.slice()
        : [],
      orderDriftPresent: Boolean(census && census.orderDriftPresent),
      orderDriftCount: census ? census.orderDriftCount : 0,
      orderDriftPhases: census &&
        Array.isArray(census.orderDriftPhases)
        ? census.orderDriftPhases.slice()
        : [],
      initialDiscoveryWindowDrift: Boolean(
        discoveryState && discoveryState.initialDiscoveryWindowDrift
      ),
      initialDiscoveryWindowDriftReasons: discoveryState &&
        Array.isArray(discoveryState.initialDiscoveryWindowDriftReasons)
        ? discoveryState.initialDiscoveryWindowDriftReasons.slice()
        : [],
      finalWindowVsInitialDriftPresent: Boolean(
        census && census.finalWindowVsInitialDriftPresent
      ),
      finalWindowVsInitialDriftReasons: census &&
        Array.isArray(census.finalWindowVsInitialDriftReasons)
        ? census.finalWindowVsInitialDriftReasons.slice()
        : [],
      finalWindowVsPreviousDriftPresent: Boolean(
        census && census.finalWindowVsPreviousDriftPresent
      ),
      finalWindowVsPreviousDriftReasons: census &&
        Array.isArray(census.finalWindowVsPreviousDriftReasons)
        ? census.finalWindowVsPreviousDriftReasons.slice()
        : []
    };
  }

  function emitReport(root, report) {
    if (!root || !root.console || typeof root.console.log !== 'function') return;
    try {
      root.console.log('%c[CinderACE ChatGPT Diagnostic]', 'color:#e8720c; font-weight:bold');
      root.console.log(JSON.stringify(report, null, 2));
    } catch (error) {
      root.console.log(JSON.stringify({
        schemaVersion: 3,
        platform: 'chatgpt',
        error: 'report-serialization-failed',
        privacy: privacyDeclaration()
      }));
    }
  }

  function emptyWindow() {
    return {
      nodes: [],
      rows: [],
      internalIds: [],
      nodeRefs: [],
      labels: [],
      visibleLabels: [],
      visibleInternalIds: [],
      mountedCount: 0,
      mountedCountExact: false,
      mountedCountTruncated: false,
      visibleCount: 0,
      sampledCount: 0,
      truncated: false,
      mode: 'unavailable',
      queryError: 'not-observed',
      scrollOffsets: []
    };
  }

  async function run(browserRoot) {
    const root = browserRoot || (typeof window !== 'undefined' ? window : globalThis);
    const doc = root && root.document;
    const clock = pageClock(root);
    const startedAt = clock();
    const deadline = startedAt + LIMITS.maxDurationMs;
    const traversalDeadline = Math.max(
      startedAt,
      deadline - LIMITS.restorationSettleMs
    );
    const labels = createOpaqueLabels();
    const report = {
      schemaVersion: 3,
      platform: 'chatgpt',
      mode: 'observational-with-bounded-bidirectional-explicit-scroll',
      privacy: privacyDeclaration(),
      behavior: {
        observationalByDefault: true,
        modelControlsInteracted: false,
        messagesSent: false,
        scrollMethod: 'explicit bounded container scrolling; no target scrolling API',
        contentOutput: 'opaque labels, metadata, and lengths only; no conversation text or fingerprints'
      },
      limits: LIMITS
    };

    if (!doc || typeof doc.querySelectorAll !== 'function') {
      const noDocumentElapsedMs = Math.max(0, clock() - startedAt);
      report.error = 'document-query-api-unavailable';
      report.initialTurnCount = 0;
      report.initial = emptyWindow();
      report.initialDiscovery = emptyWindow();
      report.initialProbe = report.initialDiscovery;
      report.observations = [];
      report.windows = [];
      report.census = {
        uniqueStableIdentityCount: 0,
        targetRegistryCapReached: false,
        capacityExceeded: false,
        overflowCount: 0,
        overflowCountCapped: false,
        identityIndeterminate: false,
        indeterminateMountedRowsPresent: false,
        indeterminateMountedRowCount: 0,
        indeterminateMountedRowCountCapped: false,
        indeterminateMountedRowPhases: [],
        identitylessMountedRowsPresent: false,
        identitylessMountedRowCount: 0,
        identitylessMountedRowCountCapped: false,
        identitylessMountedRowPhases: [],
        stableIdentityCollisionPresent: false,
        stableIdentityCollisionCount: 0,
        stableIdentityCollisionCountCapped: false,
        stableIdentityCollisionPhases: [],
        mountedSelectorUncertaintyPresent: false,
        mountedSelectorUncertaintyCount: 0,
        mountedSelectorUncertaintyCountCapped: false,
        mountedSelectorUncertaintyPhases: [],
        selectorIndeterminateMountedRowsPresent: false,
        selectorIndeterminateMountedRowCount: 0,
        selectorIndeterminateMountedRowCountCapped: false,
        selectorIndeterminateMountedRowPhases: [],
        orderDriftPresent: false,
        orderDriftCount: 0,
        orderDriftCountCapped: false,
        orderDriftPhases: [],
        identityRekeyedPresent: false,
        identityRekeyedCount: 0,
        identityRekeyedCountCapped: false,
        identityRekeyedPhases: [],
        referenceOnlyDriftPresent: false,
        referenceOnlyDriftCount: 0,
        referenceOnlyDriftCountCapped: false,
        referenceOnlyDriftPhases: [],
        finalWindowDriftPresent: false,
        finalWindowDriftCount: 0,
        finalWindowDriftCountCapped: false,
        finalWindowDriftPhases: [],
        finalWindowVsInitialDriftPresent: false,
        finalWindowVsInitialDriftCount: 0,
        finalWindowVsInitialDriftCountCapped: false,
        finalWindowVsInitialDriftReasons: [],
        finalWindowVsPreviousDriftPresent: false,
        finalWindowVsPreviousDriftCount: 0,
        finalWindowVsPreviousDriftCountCapped: false,
        finalWindowVsPreviousDriftReasons: []
      };
      report.summary = summarizeObservations([]);
      report.movement = {
        directionOrder: ['upward', 'downward'],
        upward: createDirectionEvidence(),
        downward: createDirectionEvidence(),
        bothDirectionsProbed: false,
        bothDirectionsExhausted: false,
        assessment: 'inconclusive',
        inconclusive: true,
        onlyInitialTwoNodesObserved: false,
        onlyInitialTwoNodesInterpretation: 'inconclusive',
        noMovementEvidence: false,
        noMovementInterpretation: 'inconclusive'
      };
      report.restoration = {
        attempted: false,
        targetCount: 0,
        attempts: [],
        errors: ['no-document'],
        settleWaitMs: 0,
        settleCompleted: false,
        settleReason: 'no-document',
        verificationComplete: false,
        restored: false,
        states: []
      };
      report.execution = {
        attemptedIterations: 0,
        observedTurnCount: 0,
        stopReason: 'document-query-api-unavailable',
        elapsedMs: noDocumentElapsedMs,
        durationBoundMs: LIMITS.maxDurationMs,
        timeBoundExceeded: noDocumentElapsedMs > LIMITS.maxDurationMs,
        iterationBoundReached: false
      };
      emitReport(root, report);
      return report;
    }

    const registry = [];
    const lateTargets = [];
    const discoveryState = {
      discoveryTruncated: false,
      ancestorCapReached: false,
      targetRegistryCapReached: false,
      phases: [],
      initialDiscoveryWindowDrift: false,
      initialDiscoveryWindowDriftReasons: []
    };
    const observations = [];
    const windows = [];
    const initialKeys = new Set();
    const knownKeys = new Set();
    const nodeByKey = new Map();
    const nodeIdentityByRef = new WeakMap();
    const allNewKeys = new Set();
    const allRecycledKeys = new Set();
    const directionNewKeys = {
      upward: new Set(),
      downward: new Set()
    };
    const directionRecycledKeys = {
      upward: new Set(),
      downward: new Set()
    };
    const directionEvidence = {
      upward: createDirectionEvidence(),
      downward: createDirectionEvidence()
    };
    let registryFrozen = false;
    let initialProbe = emptyWindow();
    let initialWindow = emptyWindow();
    let previousValidSnapshot = null;
    let noInitialMountedTurns = false;
    let iterations = 0;
    let stopReason = 'completed';
    let caughtError = false;
    let restorationHazard = null;
    let traversalWriteHazard = null;
    let restorationWait = {
      waitedMs: 0,
      completed: false,
      reason: 'not-attempted'
    };
    let restorationResult = { attempts: [], errors: [] };
    const windowTruncationPhases = [];
    const transientEmptyPhases = [];
    const initialDiscoveryIssuePhases = [];
    const finalWindowIssuePhases = [];
    const windowQueryErrorPhases = [];
    const windowCountUnknownPhases = [];
    const census = {
      capacityExceeded: false,
      overflowCount: 0,
      overflowCountCapped: false,
      overflowKeys: new Set(),
      identityIndeterminate: false,
      indeterminateMountedRowsPresent: false,
      indeterminateMountedRowCount: 0,
      indeterminateMountedRowCountCapped: false,
      indeterminateMountedRowPhases: [],
      identitylessMountedRowsPresent: false,
      identitylessMountedRowCount: 0,
      identitylessMountedRowCountCapped: false,
      identitylessMountedRowPhases: [],
      stableIdentityCollisionPresent: false,
      stableIdentityCollisionCount: 0,
      stableIdentityCollisionCountCapped: false,
      stableIdentityCollisionPhases: [],
      mountedSelectorUncertaintyPresent: false,
      mountedSelectorUncertaintyCount: 0,
      mountedSelectorUncertaintyCountCapped: false,
      mountedSelectorUncertaintyPhases: [],
      selectorIndeterminateMountedRowsPresent: false,
      selectorIndeterminateMountedRowCount: 0,
      selectorIndeterminateMountedRowCountCapped: false,
      selectorIndeterminateMountedRowPhases: [],
      orderDriftPresent: false,
      orderDriftCount: 0,
      orderDriftCountCapped: false,
      orderDriftPhases: [],
      identityRekeyedPresent: false,
      identityRekeyedCount: 0,
      identityRekeyedCountCapped: false,
      identityRekeyedPhases: [],
      referenceOnlyDriftPresent: false,
      referenceOnlyDriftCount: 0,
      referenceOnlyDriftCountCapped: false,
      referenceOnlyDriftPhases: [],
      finalWindowDriftPresent: false,
      finalWindowDriftCount: 0,
      finalWindowDriftCountCapped: false,
      finalWindowDriftPhases: [],
      finalWindowVsInitialDriftPresent: false,
      finalWindowVsInitialDriftCount: 0,
      finalWindowVsInitialDriftCountCapped: false,
      finalWindowVsInitialDriftReasons: [],
      finalWindowVsPreviousDriftPresent: false,
      finalWindowVsPreviousDriftCount: 0,
      finalWindowVsPreviousDriftCountCapped: false,
      finalWindowVsPreviousDriftReasons: []
    };

    try {
      // Discover from the currently mounted conversation before any movement.
      // The first element is nearest to the conversation's scroll context.
      initialProbe = windowSnapshot(root, doc, registry, labels);
      noteSnapshotEvidence(
        initialProbe,
        'initial-probe',
        0,
        windowTruncationPhases,
        transientEmptyPhases,
        initialDiscoveryIssuePhases,
        finalWindowIssuePhases,
        windowQueryErrorPhases,
        windowCountUnknownPhases
      );
      recordMountedEvidence(
        initialProbe,
        initialKeys,
        knownKeys,
        nodeByKey,
        new Set(),
        new Set(),
        census,
        'initial-probe',
        nodeIdentityByRef
      );
      initialProbe.nodes.forEach(function (node) {
        discoverInitialTargets(
          root,
          doc,
          registry,
          node,
          discoveryState,
          'initial-discovery'
        );
      });
      // Add document/window only after conversation ancestors, preserving the
      // nearest-first order used by advanceScrollPosition.
      discoverInitialTargets(
        root,
        doc,
        registry,
        null,
        discoveryState,
        'initial-discovery'
      );
      registryFrozen = true;
      movementCandidates(root, doc, registry);
      restorationHazard = restorationHazard || checkCapturedTargetConnectivity(
        doc,
        registry,
        'before-traversal'
      );

      initialWindow = windowSnapshot(root, doc, registry, labels);
      noteSnapshotEvidence(
        initialWindow,
        'initial-window',
        0,
        windowTruncationPhases,
        transientEmptyPhases,
        initialDiscoveryIssuePhases,
        finalWindowIssuePhases,
        windowQueryErrorPhases,
        windowCountUnknownPhases
      );
      recordLateScrollTargets(
        root,
        doc,
        registry,
        lateTargets,
        initialWindow.nodes,
        discoveryState,
        'initial-window'
      );
      recordMountedEvidence(
        initialWindow,
        initialKeys,
        knownKeys,
        nodeByKey,
        new Set(),
        new Set(),
        census,
        'initial-window',
        nodeIdentityByRef
      );
      noteInitialDiscoveryWindowDrift(
        discoveryState,
        initialProbe,
        initialWindow
      );
      if (snapshotIsValid(initialWindow)) {
        previousValidSnapshot = initialWindow;
      }
      rememberScrollState(root, doc, registry, initialWindow);
      initialWindow.rows.forEach(function (row) {
        if (row.internalKey) initialKeys.add(row.internalKey);
      });
      windows.push(publicWindow(initialWindow, 'initial', 0, null));

      report.initialTurnCount = initialWindow.mountedCount;
      report.initial = {
        mountedCount: initialWindow.mountedCount,
        mountedCountExact: Boolean(initialWindow.mountedCountExact),
        mountedCountTruncated: Boolean(initialWindow.mountedCountTruncated),
        sampledCount: initialWindow.sampledCount,
        truncated: initialWindow.truncated,
        mode: initialWindow.mode,
        queryError: initialWindow.queryError,
        visibleWindowIdsBefore: initialWindow.visibleLabels,
        turns: initialWindow.rows.map(function (row) {
          return publicTurnDescription(
            describeTurn(row.element, doc, row.index, root && root.CSS),
            labels
          );
        }),
        targetRegistryFrozenBeforeTraversal: registryFrozen
      };
      report.initialDiscovery = publicWindow(
        initialProbe,
        'initial-probe',
        0,
        null
      );
      report.initialProbe = report.initialDiscovery;

      noInitialMountedTurns =
        initialWindow.queryError === null &&
        initialWindow.mountedCount === 0;
      if (noInitialMountedTurns) {
        stopReason = 'no-initial-mounted-turns';
        ['upward', 'downward'].forEach(function (direction) {
          directionEvidence[direction].status = 'unavailable';
          directionEvidence[direction].unavailableReason =
            'no-initial-mounted-turns';
        });
      }

      const directionOrder = ['upward', 'downward'];
      for (
        let directionIndex = 0;
        directionIndex < directionOrder.length && !noInitialMountedTurns;
        directionIndex++
      ) {
        const direction = directionOrder[directionIndex];
        const state = directionEvidence[direction];
        const directionsRemaining = directionOrder.length - directionIndex - 1;
        const iterationLimitForDirection = LIMITS.maxIterations - directionsRemaining;

        while (
          iterations < iterationLimitForDirection &&
          clock() < traversalDeadline
        ) {
          const beforeWindow = windowSnapshot(root, doc, registry, labels);
          noteSnapshotEvidence(
            beforeWindow,
            'before-' + direction,
            report.initialTurnCount,
            windowTruncationPhases,
            transientEmptyPhases,
            initialDiscoveryIssuePhases,
            finalWindowIssuePhases,
            windowQueryErrorPhases,
            windowCountUnknownPhases
          );
          recordMountedEvidence(
            beforeWindow,
            initialKeys,
            knownKeys,
            nodeByKey,
            new Set(),
            new Set(),
            census,
            'before-' + direction,
            nodeIdentityByRef
          );
          if (snapshotIsValid(beforeWindow)) {
            previousValidSnapshot = beforeWindow;
          }
          recordLateScrollTargets(
            root,
            doc,
            registry,
            lateTargets,
            beforeWindow.nodes,
            discoveryState,
            'before-' + direction
          );
          noteUnexpectedScrollStateChanges(root, doc, registry, beforeWindow);
          if (beforeWindow.queryError) {
            state.probes++;
            state.status = 'unavailable';
            state.unavailableReason = 'turn-query-error';
            stopReason = 'turn-query-error';
            break;
          }
          if (noteTransientEmpty(
            beforeWindow,
            'before-' + direction,
            report.initialTurnCount,
            transientEmptyPhases
          )) {
            state.probes++;
            state.status = 'indeterminate';
            state.unavailableReason = 'transient-empty-window';
            stopReason = 'transient-empty-window';
            windows.push(publicWindow(beforeWindow, 'before-transient-empty', iterations, direction));
            windows.push(publicWindow(beforeWindow, 'after-transient-empty', iterations, direction));
            break;
          }

          const beforeProbeHazard = checkCapturedTargetConnectivity(
            doc,
            registry,
            'before-probe'
          );
          if (beforeProbeHazard) {
            restorationHazard = restorationHazard || beforeProbeHazard;
            state.probes++;
            state.status = 'restoration-hazard';
            state.unavailableReason = beforeProbeHazard.reason;
            stopReason = 'restoration-hazard';
            break;
          }

          const targetIndex = direction === 'upward' ? 0 : beforeWindow.nodes.length - 1;
          const target = targetIndex >= 0 ? beforeWindow.nodes[targetIndex] : null;
          const beforeDescription = describeTurn(
            target,
            doc,
            targetIndex,
            root && root.CSS
          );
          const targetSelector = stableSelectorInfo(target, doc, root && root.CSS);
          const beforeFresh = freshQuery(doc, targetSelector, target);
          const action = advanceScrollPosition(root, doc, registry, direction);
          iterations++;
          state.probes++;
          state.movementAttempted = state.movementAttempted ||
            action.attempted ||
            action.writeAttempted;
          state.movementOpportunityVerified =
            state.movementOpportunityVerified ||
            Boolean(action.movementOpportunityVerified);

          if (!action.attempted) {
            if (action.targetKey && action.writeError) {
              traversalWriteHazard = {
                targetKey: action.targetKey,
                phase: 'scroll-write',
                reason: action.writeError,
                requestedTop: action.requested && action.requested.top,
                actualTop: action.actualTop,
                positionMismatch: Boolean(action.writePositionMismatch)
              };
              state.status = 'write-hazard';
              state.unavailableReason = action.writeError;
              stopReason = 'scroll-write-hazard';
            }
            if (action.restorationHazard) {
              restorationHazard = restorationHazard || action.restorationHazard;
              state.status = 'restoration-hazard';
              state.unavailableReason = action.restorationHazard.reason;
              stopReason = 'restoration-hazard';
            }
            if (!action.restorationHazard) {
              state.unavailableReason = action.reason || action.error;
            }
            if (traversalWriteHazard) {
              state.status = 'write-hazard';
            } else if (restorationHazard) {
              state.status = 'restoration-hazard';
            } else if (action.directionExhausted) {
              state.exhausted = true;
              state.verifiedExhaustion =
                Boolean(action.movementOpportunityVerified) &&
                !restorationHazard;
              state.status = state.movementOccurred ? 'exhausted' : 'unavailable';
            } else {
              state.status = 'unavailable';
            }
            windows.push(publicWindow(beforeWindow, 'before-unavailable', iterations, direction));
            windows.push(publicWindow(beforeWindow, 'after-unavailable', iterations, direction));
            break;
          }

          const settle = await waitForSettle(
            root,
            LIMITS.settleMs,
            traversalDeadline,
            clock
          );
          const afterProbeHazard = checkCapturedTargetConnectivity(
            doc,
            registry,
            'after-probe'
          );
          if (afterProbeHazard) {
            restorationHazard = restorationHazard || afterProbeHazard;
            state.status = 'restoration-hazard';
            state.unavailableReason = afterProbeHazard.reason;
            stopReason = 'restoration-hazard';
          }
          const afterWindow = windowSnapshot(root, doc, registry, labels);
          noteSnapshotEvidence(
            afterWindow,
            'after-' + direction,
            report.initialTurnCount,
            windowTruncationPhases,
            transientEmptyPhases,
            initialDiscoveryIssuePhases,
            finalWindowIssuePhases,
            windowQueryErrorPhases,
            windowCountUnknownPhases
          );
          noteControlledScrollEffects(
            registry,
            beforeWindow,
            afterWindow,
            action.targetKey
          );
          rememberScrollState(root, doc, registry, afterWindow);
          const transientEmptyAfter = noteTransientEmpty(
            afterWindow,
            'after-' + direction,
            report.initialTurnCount,
            transientEmptyPhases
          );
          const queryErrorAfter = afterWindow.queryError !== null;
          // This can report new ancestors but never adds them to registry and
          // therefore never makes them eligible for advanceScrollPosition.
          recordLateScrollTargets(
            root,
            doc,
            registry,
            lateTargets,
            afterWindow.nodes,
            discoveryState,
            'after-' + direction
          );
          const afterFresh = freshQuery(doc, targetSelector, target);
          const afterElement = afterFresh.unique ? afterFresh.node : target;
          const afterDescription = describeTurn(
            afterElement,
            doc,
            targetIndex,
            root && root.CSS
          );
          const originalAfterDescription = describeTurn(
            target,
            doc,
            targetIndex,
            root && root.CSS
          );
          const comparison = compareMountedSnapshots(
            beforeWindow,
            afterWindow
          );
          const changed = transientEmptyAfter || queryErrorAfter
            ? false
            : comparison.changed;
          const offsetsMoved = scrollOffsetsChanged(beforeWindow, afterWindow);
          const targetMoved = scrollTargetMoved(
            beforeWindow,
            afterWindow,
            action.targetKey
          );
          const targetAfterWrite = afterWindow.scrollOffsets.find(function (entry) {
            return entry.key === action.targetKey;
          });
          const actualAfterSettleTop = targetAfterWrite
            ? targetAfterWrite.top
            : null;
          const requestedAfterWriteTop = action.requested && action.requested.top;
          const requestedPositionMismatch = Boolean(
            action.writeAttempted &&
            requestedAfterWriteTop !== null &&
            requestedAfterWriteTop !== undefined &&
            (
              actualAfterSettleTop === null ||
              actualAfterSettleTop !== requestedAfterWriteTop
            )
          );
          if (
            action.writeError ||
            requestedPositionMismatch ||
            (action.writeAttempted && !targetMoved)
          ) {
            traversalWriteHazard = {
              targetKey: action.targetKey,
              phase: 'after-scroll-write',
              reason: action.writeError ||
                (requestedPositionMismatch
                  ? 'scroll-write-position-mismatch'
                  : 'scroll-position-did-not-change'),
              requestedTop: action.requested && action.requested.top,
              actualTop: actualAfterSettleTop,
              positionMismatch: Boolean(
                action.writePositionMismatch || requestedPositionMismatch
              )
            };
            state.status = 'write-hazard';
            state.unavailableReason = traversalWriteHazard.reason;
            stopReason = 'scroll-write-hazard';
          }
          const status = classifyObservation({
            isConnectedBefore: beforeDescription.isConnected,
            isConnectedAfter: afterDescription.isConnected,
            freshQueryBefore: beforeFresh,
            freshQueryAfter: afterFresh,
            beforeIdentityKey: beforeDescription.internalKey,
            originalAfterDescription: originalAfterDescription,
            alternateIdentityUniqueBefore: Boolean(
              beforeDescription.internalKey &&
              beforeWindow.internalIds.filter(function (internalId) {
                return internalId === beforeDescription.internalKey;
              }).length === 1
            )
          });
          const newlyThisProbe = new Set();
          const recycledThisProbe = new Set();
          recordMountedEvidence(
            afterWindow,
            initialKeys,
            knownKeys,
            nodeByKey,
            newlyThisProbe,
            recycledThisProbe,
            census,
            'after-' + direction,
            nodeIdentityByRef
          );
          if (snapshotIsValid(afterWindow)) {
            previousValidSnapshot = afterWindow;
          }
          noteMountedWindowDrift(
            census,
            'after-' + direction,
            comparison
          );
          noteReferenceOnlyDrift(
            census,
            'after-' + direction,
            comparison
          );
          if (status.identityRekeyed) {
            noteIdentityRekey(census, 'after-' + direction);
          }
          newlyThisProbe.forEach(function (key) {
            allNewKeys.add(key);
            directionNewKeys[direction].add(key);
          });
          recycledThisProbe.forEach(function (key) {
            allRecycledKeys.add(key);
            directionRecycledKeys[direction].add(key);
          });
          state.mountedWindowChanged = state.mountedWindowChanged || changed;
          state.substantiveMountedWindowChanged =
            state.substantiveMountedWindowChanged ||
            comparison.identityMembershipChanged ||
            newlyThisProbe.size > 0 ||
            recycledThisProbe.size > 0;
          state.orderDrift = state.orderDrift || comparison.orderDrift;
          state.referenceOnlyDrift =
            state.referenceOnlyDrift || comparison.referenceOnlyDrift;
          state.scrollPositionChanged = state.scrollPositionChanged || offsetsMoved;
          state.movementOccurred = state.movementOccurred || offsetsMoved;

          const observation = {
            index: iterations - 1,
            id: labels.labelFor(
              beforeDescription.element,
              beforeDescription.internalKey
            ),
            stableIdAvailable: beforeDescription.stableIdAvailable,
            stableAttributesBefore: stableAttributePresence(
              beforeDescription.stableAttributes
            ),
            stableAttributesAfter: stableAttributePresence(
              afterDescription.stableAttributes
            ),
            stableAttributeSourcesBefore: beforeDescription.stableAttributeSources,
            stableAttributeSourcesAfter: afterDescription.stableAttributeSources,
            stableSelectorAvailable: Boolean(beforeDescription.stableSelector),
            stableSelectorMatchCount: beforeDescription.stableSelectorMatchCount,
            stableSelectorMatchCountExact:
              beforeDescription.stableSelectorMatchCountExact,
            stableSelectorMatchCountTruncated:
              beforeDescription.stableSelectorMatchCountTruncated,
            stableSelectorQueryError: beforeDescription.stableSelectorQueryError,
            stableSelectorIndeterminate: beforeDescription.stableSelectorIndeterminate,
            stableSelectorReason: beforeDescription.stableSelectorReason,
            isConnected: {
              before: beforeDescription.isConnected,
              after: afterDescription.isConnected
            },
            before: {
              role: beforeDescription.role,
              roleSource: beforeDescription.roleSource,
              contentSource: beforeDescription.contentSource,
              textLength: beforeDescription.textLength,
              textLengthTruncated: beforeDescription.textLengthTruncated
            },
            after: {
              role: afterDescription.role,
              roleSource: afterDescription.roleSource,
              contentSource: afterDescription.contentSource,
              textLength: afterDescription.textLength,
              textLengthTruncated: afterDescription.textLengthTruncated
            },
            controlledScroll: Object.assign({}, action, {
              settleWaitMs: settle.waitedMs,
              settleCompleted: settle.completed
            }),
            freshQuery: {
              before: publicFreshQuery(beforeFresh),
              after: publicFreshQuery(afterFresh)
            },
            visibleWindowIdsBefore: beforeWindow.visibleLabels,
            visibleWindowIdsAfter: afterWindow.visibleLabels,
            mountedWindowIdsBefore: beforeWindow.labels,
            mountedWindowIdsAfter: afterWindow.labels,
            scrollOffsetsBefore: beforeWindow.scrollOffsets,
            scrollOffsetsAfter: afterWindow.scrollOffsets,
            mountedWindowChanged: changed,
            scrollPositionChanged: offsetsMoved,
            targetScrollPositionChanged: targetMoved,
            direction: direction,
            newlyMountedThisProbe: boundedLabels(newlyThisProbe, labels),
            recycledThisProbe: boundedLabels(recycledThisProbe, labels),
            status: status
          };
          observations.push(observation);
          windows.push(publicWindow(beforeWindow, 'before-scroll', iterations, direction));
          windows.push(publicWindow(afterWindow, 'after-scroll', iterations, direction));

          if (restorationHazard) break;
          if (traversalWriteHazard) break;

          if (transientEmptyAfter) {
            state.status = 'indeterminate';
            state.unavailableReason = 'transient-empty-window';
            stopReason = 'transient-empty-window';
            break;
          }

          if (queryErrorAfter) {
            state.status = 'indeterminate';
            state.unavailableReason = 'traversal-window-query-error';
            stopReason = 'traversal-window-query-error';
            break;
          }

          if (!offsetsMoved) {
            state.unavailableReason = action.error || 'scroll-position-did-not-change';
            state.status = 'unavailable';
            break;
          }
          if (clock() >= traversalDeadline) {
            state.status = 'bounded-by-duration';
            stopReason = 'maxDurationMs';
            break;
          }
        }

        if (state.status === 'not-probed' && iterations >= iterationLimitForDirection) {
          state.status = 'bounded-by-iterations';
        } else if (
          state.status === 'not-probed' &&
          clock() >= traversalDeadline
        ) {
          state.status = 'bounded-by-duration';
        }

        finalizeDirectionEvidence(
          state,
          direction,
          labels,
          directionNewKeys[direction],
          directionRecycledKeys[direction]
        );

        if (restorationHazard) break;
        if (traversalWriteHazard) break;

        if (clock() >= traversalDeadline && directionIndex < directionOrder.length - 1) {
          stopReason = 'maxDurationMs';
          break;
        }
        if (iterations >= LIMITS.maxIterations && directionIndex < directionOrder.length - 1) {
          stopReason = 'maxIterations';
          break;
        }
      }
    } catch (error) {
      caughtError = true;
      stopReason = 'error';
    } finally {
      try {
        captureTraversalEndEvidence(root, doc, registry);
        restorationResult = restoreAllScrollStates(root, doc, registry);
        const restoreHazardAttempt = restorationResult.attempts.find(function (attempt) {
          return attempt.error === 'captured-scroll-target-disconnected' ||
            attempt.error === 'captured-document-scroll-target-replaced';
        });
        if (restoreHazardAttempt && !restorationHazard) {
          restorationHazard = {
            targetKey: restoreHazardAttempt.key,
            phase: 'before-restoration',
            reason: restoreHazardAttempt.error
          };
        }
        restorationWait = await waitForSettle(
          root,
          LIMITS.restorationSettleMs,
          deadline,
          clock
        );
      } catch (error) {
        restorationWait = {
          waitedMs: 0,
          completed: false,
          reason: 'settle-error'
        };
        restorationResult.errors.push('restoration-settle-error');
      }

      // Take the final mounted-window snapshot before final connectivity
      // verification so a query-triggered replacement cannot escape the
      // fail-closed check.
      const finalSnapshot = windowSnapshot(root, doc, registry, labels);
      noteSnapshotEvidence(
        finalSnapshot,
        'after-restoration',
        report.initialTurnCount,
        windowTruncationPhases,
        transientEmptyPhases,
        initialDiscoveryIssuePhases,
        finalWindowIssuePhases,
        windowQueryErrorPhases,
        windowCountUnknownPhases
      );
      const finalVsPreviousComparison = snapshotIsValid(finalSnapshot) &&
        snapshotIsValid(previousValidSnapshot)
        ? compareMountedSnapshots(previousValidSnapshot, finalSnapshot)
        : null;
      const finalVsInitialComparison = snapshotIsValid(finalSnapshot) &&
        snapshotIsValid(initialWindow)
        ? compareMountedSnapshots(initialWindow, finalSnapshot)
        : null;
      noteFinalWindowDrift(
        census,
        finalVsPreviousComparison,
        'previous'
      );
      noteFinalWindowDrift(
        census,
        finalVsInitialComparison,
        'initial'
      );
      noteMountedWindowDrift(
        census,
        'final-vs-previous',
        finalVsPreviousComparison
      );
      noteMountedWindowDrift(
        census,
        'final-vs-initial',
        finalVsInitialComparison
      );
      noteReferenceOnlyDrift(
        census,
        'final-vs-previous',
        finalVsPreviousComparison
      );
      noteReferenceOnlyDrift(
        census,
        'final-vs-initial',
        finalVsInitialComparison
      );
      recordLateScrollTargets(
        root,
        doc,
        registry,
        lateTargets,
        finalSnapshot.nodes,
        discoveryState,
        'final-window'
      );
      recordMountedEvidence(
        finalSnapshot,
        initialKeys,
        knownKeys,
        nodeByKey,
        new Set(),
        new Set(),
        census,
        'final-window',
        nodeIdentityByRef
      );
      const finalConnectivityHazard = checkCapturedTargetConnectivity(
        doc,
        registry,
        'final-verification'
      );
      if (finalConnectivityHazard && !restorationHazard) {
        restorationHazard = finalConnectivityHazard;
      }
      const verification = verifyRestoration(
        root,
        doc,
        registry,
        restorationResult.attempts,
        restorationWait.completed,
        restorationHazard
      );
      const invalidCapturedTarget = verification.states.find(function (state) {
        return state.kind !== 'window' &&
          (!state.connectedBeforeTraversal || !state.connectedAtVerification);
      });
      if (invalidCapturedTarget && !restorationHazard) {
        restorationHazard = {
          targetKey: invalidCapturedTarget.key,
          phase: 'final-verification',
          reason: invalidCapturedTarget.kind === 'document' &&
            invalidCapturedTarget.isConnectedAtVerification
            ? 'captured-document-scroll-target-replaced'
            : 'captured-scroll-target-disconnected'
        };
        verification.verificationComplete = false;
        verification.restored = false;
      }
      if (restorationHazard) {
        verification.verificationComplete = false;
        verification.restored = false;
      }
      if (restorationHazard && !caughtError) {
        stopReason = 'restoration-hazard';
      }
      report.restoration = {
        attempted: registry.length > 0,
        targetCount: registry.length,
        attempts: restorationResult.attempts,
        errors: restorationResult.errors,
        settleWaitMs: restorationWait.waitedMs,
        settleCompleted: restorationWait.completed,
        settleReason: restorationWait.reason,
        hazard: restorationHazard
          ? {
            reason: restorationHazard.reason,
            phase: restorationHazard.phase,
            targetKey: restorationHazard.targetKey,
            recovery: 'not-attempted; fail-closed'
          }
          : null,
        failClosed: Boolean(restorationHazard),
        verificationComplete: verification.verificationComplete,
        restored: verification.restored,
        states: verification.states
      };
      report.finalWindow = publicWindow(
        finalSnapshot,
        'after-restoration',
        iterations,
        null
      );
    }

    if (!report.initial) {
      report.initialTurnCount = 0;
      report.initial = emptyWindow();
    }

    const elapsedMs = Math.max(0, clock() - startedAt);
    const timeBoundExceeded = elapsedMs > LIMITS.maxDurationMs;
    report.summary = summarizeObservations(observations);
    const targetValidity = assessTraversalTargets(
      root,
      doc,
      registry,
      lateTargets,
      noInitialMountedTurns,
      windowTruncationPhases,
      transientEmptyPhases,
      initialDiscoveryIssuePhases,
      finalWindowIssuePhases,
      windowQueryErrorPhases,
      windowCountUnknownPhases,
      census,
      discoveryState
    );
    const gateReasons = targetValidity.reasons.slice();
    const addGateReason = function (reason) {
      if (gateReasons.indexOf(reason) === -1) gateReasons.push(reason);
    };
    if (caughtError) addGateReason('diagnostic-error');
    if (restorationHazard || (report.restoration && report.restoration.failClosed)) {
      addGateReason('restoration-hazard');
    }
    if (traversalWriteHazard) {
      addGateReason('scroll-write-hazard');
      if (traversalWriteHazard.reason === 'scroll-write-position-mismatch') {
        addGateReason('scroll-write-position-mismatch');
      }
    }
    if (!report.restoration || !report.restoration.settleCompleted) {
      addGateReason('restoration-settle-incomplete');
    }
    if (!report.restoration || !report.restoration.verificationComplete) {
      addGateReason('restoration-verification-incomplete');
    }
    if (!report.restoration || !report.restoration.restored) {
      addGateReason('restoration-not-restored');
    }
    if (timeBoundExceeded) addGateReason('time-bound-exceeded');
    if (noInitialMountedTurns) addGateReason('no-initial-mounted-turns');
    const initialSelectorIndeterminate = Boolean(
      report.initial &&
      Array.isArray(report.initial.turns) &&
      report.initial.turns.some(function (turn) {
        return turn && turn.stableSelectorIndeterminate;
      })
    );
    if (report.summary.indeterminate.count > 0 || initialSelectorIndeterminate) {
      addGateReason('selector-indeterminacy-present');
    }
    const executionGate = {
      valid: gateReasons.length === 0,
      reasons: gateReasons,
      restorationValid: Boolean(
        report.restoration &&
        report.restoration.restored &&
        report.restoration.verificationComplete &&
        report.restoration.settleCompleted &&
        !report.restoration.failClosed
      ),
      targetTopologyValid: targetValidity.valid,
      timeBoundValid: !timeBoundExceeded
    };

    const bothDirectionsProbed =
      directionEvidence.upward.probes > 0 &&
      directionEvidence.downward.probes > 0;
    const rawBothDirectionsExhausted =
      directionEvidence.upward.exhausted &&
      directionEvidence.downward.exhausted &&
      directionEvidence.upward.verifiedExhaustion &&
      directionEvidence.downward.verifiedExhaustion;
    const bothDirectionsExhausted =
      executionGate.valid &&
      bothDirectionsProbed &&
      rawBothDirectionsExhausted;
    const mountedWindowChangedEvidence =
      directionEvidence.upward.mountedWindowChanged ||
      directionEvidence.downward.mountedWindowChanged;
    const substantiveMountedWindowChangedEvidence =
      directionEvidence.upward.substantiveMountedWindowChanged ||
      directionEvidence.downward.substantiveMountedWindowChanged;
    const orderDriftEvidence =
      directionEvidence.upward.orderDrift ||
      directionEvidence.downward.orderDrift;
    const scrollPositionChanged =
      directionEvidence.upward.scrollPositionChanged ||
      directionEvidence.downward.scrollPositionChanged;
    const onlyInitialTwoNodesObserved = Boolean(
      report.initialTurnCount === 2 &&
      knownKeys.size <= 2 &&
      allNewKeys.size === 0 &&
      allRecycledKeys.size === 0 &&
      !mountedWindowChangedEvidence &&
      !scrollPositionChanged
    );
    const noMovementEvidence = Boolean(
      !noInitialMountedTurns &&
      !mountedWindowChangedEvidence &&
      !scrollPositionChanged &&
      allNewKeys.size === 0 &&
      allRecycledKeys.size === 0
    );
    const inconclusive = !bothDirectionsExhausted;

    finalizeDirectionEvidence(
      directionEvidence.upward,
      'upward',
      labels,
      directionNewKeys.upward,
      directionRecycledKeys.upward
    );
    finalizeDirectionEvidence(
      directionEvidence.downward,
      'downward',
      labels,
      directionNewKeys.downward,
      directionRecycledKeys.downward
    );

    ['upward', 'downward'].forEach(function (direction) {
      const state = directionEvidence[direction];
      state.rawExhausted = state.exhausted;
      state.rawVerifiedExhaustion = state.verifiedExhaustion;
      state.exhaustionInvalidated = !executionGate.valid;
      if (!executionGate.valid) {
        state.exhausted = false;
        state.verifiedExhaustion = false;
      }
    });

    if (!caughtError && !restorationHazard) {
      if (iterations >= LIMITS.maxIterations) {
        stopReason = 'maxIterations';
      } else if (clock() >= deadline) {
        stopReason = 'maxDurationMs';
      } else if (bothDirectionsExhausted) {
        stopReason = 'both-directions-exhausted';
      } else if (stopReason === 'completed') {
        stopReason = 'traversal-inconclusive';
      }
    }

    report.observations = observations;
    report.windows = windows;
    report.summary = summarizeObservations(observations);
    report.census = {
      uniqueStableIdentityCount: knownKeys.size,
      targetRegistryCapReached: Boolean(
        discoveryState && discoveryState.targetRegistryCapReached
      ),
      capacityExceeded: Boolean(census.capacityExceeded),
      overflowCount: Math.min(census.overflowCount, LIMITS.maxTurns + 1),
      overflowCountCapped: Boolean(census.overflowCountCapped),
      identityIndeterminate: Boolean(census.identityIndeterminate),
      indeterminateMountedRowsPresent: Boolean(
        census.indeterminateMountedRowsPresent
      ),
      indeterminateMountedRowCount: census.indeterminateMountedRowCount,
      indeterminateMountedRowCountCapped: Boolean(
        census.indeterminateMountedRowCountCapped
      ),
      indeterminateMountedRowPhases: census.indeterminateMountedRowPhases.slice(),
      identitylessMountedRowsPresent: Boolean(
        census.identitylessMountedRowsPresent
      ),
      identitylessMountedRowCount: census.identitylessMountedRowCount,
      identitylessMountedRowCountCapped: Boolean(
        census.identitylessMountedRowCountCapped
      ),
      identitylessMountedRowPhases: census.identitylessMountedRowPhases.slice(),
      stableIdentityCollisionPresent: Boolean(
        census.stableIdentityCollisionPresent
      ),
      stableIdentityCollisionCount: census.stableIdentityCollisionCount,
      stableIdentityCollisionCountCapped: Boolean(
        census.stableIdentityCollisionCountCapped
      ),
      stableIdentityCollisionPhases: census.stableIdentityCollisionPhases.slice(),
      mountedSelectorUncertaintyPresent: Boolean(
        census.mountedSelectorUncertaintyPresent
      ),
      mountedSelectorUncertaintyCount: census.mountedSelectorUncertaintyCount,
      mountedSelectorUncertaintyCountCapped: Boolean(
        census.mountedSelectorUncertaintyCountCapped
      ),
      mountedSelectorUncertaintyPhases: census.mountedSelectorUncertaintyPhases.slice(),
      selectorIndeterminateMountedRowsPresent: Boolean(
        census.selectorIndeterminateMountedRowsPresent
      ),
      selectorIndeterminateMountedRowCount:
        census.selectorIndeterminateMountedRowCount,
      selectorIndeterminateMountedRowCountCapped: Boolean(
        census.selectorIndeterminateMountedRowCountCapped
      ),
      selectorIndeterminateMountedRowPhases:
        census.selectorIndeterminateMountedRowPhases.slice(),
      orderDriftPresent: Boolean(census.orderDriftPresent),
      orderDriftCount: census.orderDriftCount,
      orderDriftCountCapped: Boolean(census.orderDriftCountCapped),
      orderDriftPhases: census.orderDriftPhases.slice(),
      identityRekeyedPresent: Boolean(census.identityRekeyedPresent),
      identityRekeyedCount: census.identityRekeyedCount,
      identityRekeyedCountCapped: Boolean(census.identityRekeyedCountCapped),
      identityRekeyedPhases: census.identityRekeyedPhases.slice(),
      referenceOnlyDriftPresent: Boolean(census.referenceOnlyDriftPresent),
      referenceOnlyDriftCount: census.referenceOnlyDriftCount,
      referenceOnlyDriftCountCapped: Boolean(census.referenceOnlyDriftCountCapped),
      referenceOnlyDriftPhases: census.referenceOnlyDriftPhases.slice(),
      finalWindowDriftPresent: Boolean(census.finalWindowDriftPresent),
      finalWindowDriftCount: census.finalWindowDriftCount,
      finalWindowDriftCountCapped: Boolean(census.finalWindowDriftCountCapped),
      finalWindowDriftPhases: census.finalWindowDriftPhases.slice(),
      finalWindowVsInitialDriftPresent: Boolean(
        census.finalWindowVsInitialDriftPresent
      ),
      finalWindowVsInitialDriftCount: census.finalWindowVsInitialDriftCount || 0,
      finalWindowVsInitialDriftCountCapped: Boolean(
        census.finalWindowVsInitialDriftCountCapped
      ),
      finalWindowVsInitialDriftReasons:
        Array.isArray(census.finalWindowVsInitialDriftReasons)
          ? census.finalWindowVsInitialDriftReasons.slice()
          : [],
      finalWindowVsPreviousDriftPresent: Boolean(
        census.finalWindowVsPreviousDriftPresent
      ),
      finalWindowVsPreviousDriftCount:
        census.finalWindowVsPreviousDriftCount || 0,
      finalWindowVsPreviousDriftCountCapped: Boolean(
        census.finalWindowVsPreviousDriftCountCapped
      ),
      finalWindowVsPreviousDriftReasons:
        Array.isArray(census.finalWindowVsPreviousDriftReasons)
          ? census.finalWindowVsPreviousDriftReasons.slice()
          : []
    };
    report.movement = {
      directionOrder: ['upward', 'downward'],
      upward: directionEvidence.upward,
      downward: directionEvidence.downward,
      bothDirectionsProbed: bothDirectionsProbed,
      bothDirectionsExhausted: bothDirectionsExhausted,
      upwardMovementUnavailable: directionEvidence.upward.status === 'unavailable',
      upwardMovedWithoutMountedWindowChange:
        directionEvidence.upward.status === 'moved-no-window-change',
      newlyMountedStableIds: boundedLabels(allNewKeys, labels),
      newlyMountedOlderIds: boundedLabels(directionNewKeys.upward, labels),
      newlyMountedOlderIdsDiscovered: boundedLabels(directionNewKeys.upward, labels),
      replacedOrRecycledStableIds: boundedLabels(allRecycledKeys, labels),
      nodesReplacedOrRecycled: {
        count: Math.min(allRecycledKeys.size, LIMITS.maxTurns),
        ids: boundedLabels(allRecycledKeys, labels)
      },
      mountedWindowChanged: mountedWindowChangedEvidence,
      substantiveMountedWindowChanged: substantiveMountedWindowChangedEvidence,
      orderDrift: orderDriftEvidence,
      scrollPositionChanged: scrollPositionChanged,
      rawBothDirectionsExhausted: rawBothDirectionsExhausted,
      onlyInitialTwoNodesObserved: onlyInitialTwoNodesObserved,
      initialWindowOnlyNoMovementEvidence: onlyInitialTwoNodesObserved,
      onlyInitialTwoNodesInterpretation: inconclusive
        ? 'inconclusive; both directions were not verified exhausted'
        : 'no mounted-window change after bidirectional exhaustion; not evidence that virtualization is absent',
      noMovementEvidence: noMovementEvidence,
      noMovementInterpretation: inconclusive
        ? noInitialMountedTurns
          ? 'inconclusive; no-initial-mounted-turns; not a loaded conversation'
          : 'inconclusive; no movement evidence is not evidence that virtualization is absent'
        : 'no mounted-window change after bidirectional exhaustion; not evidence that virtualization is absent',
      noInitialMountedTurns: noInitialMountedTurns,
      selectorIndeterminateInitial: initialSelectorIndeterminate,
      census: report.census,
      assessment: inconclusive
        ? 'inconclusive'
        : substantiveMountedWindowChangedEvidence ||
          allNewKeys.size > 0 ||
          allRecycledKeys.size > 0
          ? 'mounted-window-change-observed'
          : 'no-mounted-window-change-after-bidirectional-exhaustion',
      inconclusive: inconclusive,
      windowsCompared: observations.length,
      writeHazard: traversalWriteHazard
        ? {
          targetKey: traversalWriteHazard.targetKey,
          phase: traversalWriteHazard.phase,
          reason: traversalWriteHazard.reason,
          requestedTop: traversalWriteHazard.requestedTop === undefined
            ? null
            : traversalWriteHazard.requestedTop,
          actualTop: traversalWriteHazard.actualTop === undefined
            ? null
            : traversalWriteHazard.actualTop,
          positionMismatch: Boolean(traversalWriteHazard.positionMismatch)
        }
        : null,
      assessmentGate: executionGate,
      targetValidity: targetValidity
    };
    report.targetRegistry = {
      frozenBeforeTraversal: registryFrozen,
      movableTargetCount: registry.length,
      lateTargetCount: lateTargets.length,
      lateTargetsNeverMoved: true,
      discoveryTruncated: Boolean(discoveryState.discoveryTruncated),
      ancestorCapReached: Boolean(discoveryState.ancestorCapReached),
      targetRegistryCapReached: Boolean(
        discoveryState.targetRegistryCapReached
      ),
      discoveryTruncationPhases: discoveryState.phases.slice(),
      initialDiscoveryWindowDrift: Boolean(
        discoveryState.initialDiscoveryWindowDrift
      ),
      initialDiscoveryWindowDriftReasons:
        discoveryState.initialDiscoveryWindowDriftReasons.slice(),
      finalWindowVsInitialDriftPresent: Boolean(
        census.finalWindowVsInitialDriftPresent
      ),
      finalWindowVsInitialDriftReasons:
        Array.isArray(census.finalWindowVsInitialDriftReasons)
          ? census.finalWindowVsInitialDriftReasons.slice()
          : [],
      finalWindowVsPreviousDriftPresent: Boolean(
        census.finalWindowVsPreviousDriftPresent
      ),
      finalWindowVsPreviousDriftReasons:
        Array.isArray(census.finalWindowVsPreviousDriftReasons)
          ? census.finalWindowVsPreviousDriftReasons.slice()
          : [],
      validity: targetValidity
    };
    report.scrollContainers = registry.map(function (entry) {
      return {
        key: entry.key,
        kind: entry.kind,
        duplicateOf: entry.duplicateOf || null,
        descriptor: entry.descriptor,
        capturedBeforeTraversal: entry.capturedBeforeTraversal,
        conversationRelevant: Boolean(entry.conversationRelevant),
        initialVerticalRange: entry.initialVerticalRangeObserved,
        currentVerticalRange: entry.verticalRangeObserved,
        verticalRangeKnown: entry.verticalRangeKnown,
        verticalRangeChangedDuringRun: Boolean(entry.verticalRangeChangedDuringRun),
        verticalRangeBecamePositive: Boolean(entry.verticalRangeBecamePositive),
        rangeTopologyChangePhases: entry.rangeTopologyChangePhases.slice(),
        verticalCoordinatesObservable: entry.verticalCoordinatesObservable,
        connectedBeforeTraversal: entry.connectedBeforeTraversal !== false,
        connectivity: entry.connectivity
          ? {
            beforeProbe: entry.connectivity.beforeProbe.slice(),
            afterProbe: entry.connectivity.afterProbe.slice(),
            final: entry.connectivity.final,
            isConnectedBeforeTraversal: entry.connectivity.isConnectedBeforeTraversal,
            activeDocumentTargetBeforeTraversal:
              entry.connectivity.activeDocumentTargetBeforeTraversal,
            isConnectedBeforeProbe: entry.connectivity.isConnectedBeforeProbe.slice(),
            isConnectedAfterProbe: entry.connectivity.isConnectedAfterProbe.slice(),
            activeDocumentTargetBeforeProbe:
              entry.connectivity.activeDocumentTargetBeforeProbe.slice(),
            activeDocumentTargetAfterProbe:
              entry.connectivity.activeDocumentTargetAfterProbe.slice(),
            isConnectedFinal: entry.connectivity.isConnectedFinal,
            activeDocumentTargetFinal: entry.connectivity.activeDocumentTargetFinal
          }
          : null,
        directionState: entry.directionState
          ? {
            upward: Object.assign({}, entry.directionState.upward),
            downward: Object.assign({}, entry.directionState.downward)
          }
          : null,
        eligibleForMovement: entryHasObservableOriginal(entry)
      };
    });
    report.lateScrollTargets = lateTargets.map(function (entry) {
      return {
        key: entry.key,
        kind: entry.kind,
        depth: entry.depth,
        capturedBeforeTraversal: entry.capturedBeforeTraversal,
        eligibleForMovement: false,
        reason: entry.reason,
        firstSeenPhase: entry.firstSeenPhase || null,
        descriptor: entry.descriptor
      };
    });
    report.originalScrollState = registry.map(function (entry) {
      return publicScrollState(entry, root);
    });
    report.execution = {
      attemptedIterations: iterations,
      observedTurnCount: knownKeys.size,
      stopReason: stopReason,
      elapsedMs: elapsedMs,
      durationBoundMs: LIMITS.maxDurationMs,
      traversalDurationBoundMs: Math.max(0, LIMITS.maxDurationMs - LIMITS.restorationSettleMs),
      timeBoundExceeded: timeBoundExceeded,
      iterationBoundReached: iterations >= LIMITS.maxIterations
    };
    if (caughtError) report.error = 'diagnostic-error';
    emitReport(root, report);
    return report;
  }

  return {
    LIMITS: LIMITS,
    TURN_SELECTOR: TURN_SELECTOR,
    STABLE_ATTRIBUTES: STABLE_ATTRIBUTES.slice(),
    createOpaqueLabels: createOpaqueLabels,
    escapeCss: escapeCss,
    classifyObservation: classifyObservation,
    summarizeObservations: summarizeObservations,
    run: run
  };
});
