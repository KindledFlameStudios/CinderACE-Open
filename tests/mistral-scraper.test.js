'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

class FixtureText {
  constructor(text) { this.nodeType = 3; this.textContent = String(text); }
}

class FixtureStyle {
  constructor(values = {}) { this.values = new Map(Object.entries(values)); }
  getPropertyValue(property) { return this.values.get(property)?.value || ''; }
  getPropertyPriority(property) { return this.values.get(property)?.priority || ''; }
  setProperty(property, value, priority = '') { this.values.set(property, { value, priority }); }
  removeProperty(property) { this.values.delete(property); }
}

class FixtureElement {
  constructor(tag, attributes = {}, children = []) {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.attributes = { ...attributes };
    this.className = attributes.class || '';
    this.children = [];
    this.childNodes = [];
    this.parentElement = null;
    this.style = new FixtureStyle();
    for (const child of children) this.append(child);
  }

  append(child) {
    child.parentElement = this;
    this.childNodes.push(child);
    if (child.nodeType === 1) this.children.push(child);
    return child;
  }

  remove(child) {
    this.childNodes = this.childNodes.filter(node => node !== child);
    this.children = this.children.filter(node => node !== child);
    if (child.parentElement === this) child.parentElement = null;
  }

  prepend(child) {
    child.parentElement = this;
    this.childNodes.unshift(child);
    if (child.nodeType === 1) this.children.unshift(child);
    return child;
  }

  get textContent() { return this.childNodes.map(child => child.textContent || '').join(''); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  contains(target) { return target === this || this.children.some(child => child.contains?.(target)); }

  matches(selector) {
    const alternatives = selector.split(',').map(part => part.trim());
    return alternatives.some(part => {
      const attr = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (attr) return Object.hasOwn(this.attributes, attr[1]) &&
        (attr[2] === undefined || this.attributes[attr[1]] === attr[2]);
      if (part.startsWith('.')) return this.className.split(/\s+/).includes(part.slice(1));
      return this.tagName === part.toUpperCase();
    });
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

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function text(textValue) { return new FixtureText(textValue); }

function makeMessage(root, id, role, answer, {
  reasoningButton = false,
  thinkingButtons = null,
  mountedReasoning = []
} = {}) {
  const message = new FixtureElement('div', {
    'data-message-author-role': role,
    'data-message-id': id
  });
  message.extraHeight = 0;
  message.getBoundingClientRect = () => {
    const index = root.children.indexOf(message);
    const beforeHeight = root.children.slice(0, index)
      .reduce((sum, sibling) => sum + 100 + sibling.extraHeight, 0);
    const top = root.getBoundingClientRect().top + beforeHeight - root.scrollTop;
    return { top, bottom: top + 100 + message.extraHeight };
  };

  if (role === 'assistant') {
    const addReasoning = (content, partId) => {
      const part = new FixtureElement('div', {
        'data-message-part-type': 'reasoning', ...(partId ? { id: partId } : {})
      }, content ? [new FixtureElement('p', {}, [text(content)])] : []);
      message.extraHeight += 80;
      message.append(part);
      return part;
    };
    for (const item of mountedReasoning) addReasoning(item.content, item.id);

    const controls = thinkingButtons || (reasoningButton
      ? [{ state: 'closed', content: 'Synthetic reasoning' }]
      : []);
    for (const control of controls) {
      const state = control.state || 'closed';
      const attributes = {};
      if (state === 'open' || state === 'closed') {
        attributes['aria-expanded'] = state === 'open' ? 'true' : 'false';
        attributes['data-state'] = state;
      }
      const targetIds = control.targetIds || (control.targetId ? [control.targetId] : []);
      if (targetIds.length) attributes['aria-controls'] = targetIds.join(' ');
      const button = message.append(new FixtureElement('button', attributes, [
        new FixtureElement('div', {}, [text('Thought for 2 seconds')])
      ]));
      button.click = () => {
        root.thinkingClicks++;
        if (control.toggleOnClick) {
          for (const targetId of targetIds) {
            const part = documentFixtureGetById(root, targetId);
            if (part?.parentElement?.remove) {
              part.parentElement.remove(part);
              message.extraHeight = Math.max(0, message.extraHeight - 80);
            }
          }
          return;
        }
        if (targetIds.length) {
          for (let index = 0; index < targetIds.length; index++) {
            const targetId = targetIds[index];
            let part = documentFixtureGetById(root, targetId);
            const content = control.contents?.[index] || control.content || 'Synthetic reasoning';
            if (!part) {
              part = addReasoning(content, targetId);
            } else if (!part.querySelector('p')) {
              part.append(new FixtureElement('p', {}, [text(content)]));
              message.extraHeight += 80;
            }
          }
        } else {
          addReasoning(control.content || 'Synthetic reasoning');
        }
        button.setAttribute('aria-expanded', 'true');
        button.setAttribute('data-state', 'open');
      };
    }
    message.append(new FixtureElement('div', { 'data-message-part-type': 'answer' }, [
      new FixtureElement('p', {}, [text(answer)])
    ]));
  } else {
    message.append(new FixtureElement('div', { class: 'markdown-container-style' }, [
      new FixtureElement('p', {}, [text(answer)])
    ]));
  }
  return message;
}

function documentFixtureGetById(root, id) {
  const layout = root.parentElement;
  return layout?.querySelectorAll('[id]').find(element => element.getAttribute('id') === id) || null;
}

function makeFixture({
  scrollHeight = 1000,
  clientHeight = 240,
  scrollTop = 400,
  historyOnTop = false,
  growEveryWait = false,
  reasoning = false,
  thinkingMessages = {},
  throwOnTop = false
} = {}) {
  const timeouts = [];
  const scrollWrites = [];
  const styleAtWait = [];
  const layout = new FixtureElement('main');
  const distractor = new FixtureElement('div', {
    class: 'rounded-[inherit] [&>div]:!block'
  });
  distractor.id = 'empty-distractor';
  distractor.clientHeight = 240;
  distractor.scrollHeight = 240;
  distractor.scrollTop = 0;
  distractor.computedOverflowY = 'scroll';
  distractor.getBoundingClientRect = () => ({ top: 0, bottom: distractor.clientHeight });

  const root = new FixtureElement('div', { class: 'actual-conversation-scrollport' });
  root.computedOverflowY = 'scroll';
  root.thinkingClicks = 0;
  layout.append(distractor);
  layout.append(root);
  root.clientHeight = clientHeight;
  root._baseScrollHeight = scrollHeight;
  root.getBoundingClientRect = () => ({ top: 0, bottom: root.clientHeight });
  Object.defineProperty(root, 'scrollHeight', {
    get() {
      return root._baseScrollHeight + Math.max(0, root.children.length - 8) * 100 +
        root.children.reduce((sum, child) => sum + child.extraHeight, 0);
    }
  });
  let position = scrollTop;
  Object.defineProperty(root, 'scrollTop', {
    get() { return position; },
    set(value) {
      const clamped = Math.max(0, Math.min(root.scrollHeight - root.clientHeight, Number(value) || 0));
      if (clamped === 0 && throwOnTop) throw new Error('Synthetic scroll failure');
      scrollWrites.push(clamped);
      position = clamped;
      if (clamped === 0 && historyOnTop) {
        historyOnTop = false;
        root.prepend(makeMessage(root, 'older', 'user', 'An older synthetic message.'));
      }
    }
  });

  for (let index = 0; index < 8; index++) {
    const thinkingOptions = thinkingMessages[index] || {
      reasoningButton: reasoning && index === 3
    };
    root.append(makeMessage(root, `message-${index}`, index % 2 ? 'assistant' : 'user', `Synthetic text ${index}.`, {
      ...thinkingOptions
    }));
  }
  layout.clientHeight = 240;
  layout.scrollHeight = 240;
  layout.scrollTop = 0;
  layout.computedOverflowY = 'hidden';
  const documentScroller = layout;
  root.style = new FixtureStyle({
    'scroll-behavior': { value: 'smooth', priority: 'important' },
    'overflow-anchor': { value: 'auto', priority: '' }
  });

  const document = {
    title: 'Synthetic Mistral fixture',
    scrollingElement: documentScroller,
    querySelector(selector) {
      if (selector === 'div[class*="rounded-[inherit]"][class*="[&>div]:!block"]') return distractor;
      return null;
    },
    querySelectorAll(selector) { return layout.querySelectorAll(selector); },
    getElementById(id) { return documentFixtureGetById(root, id); }
  };
  let listener;
  const context = vm.createContext({
    document,
    window: {
      location: { href: 'https://chat.mistral.ai/chat/synthetic' },
      getComputedStyle(element) { return { overflowY: element.computedOverflowY || 'visible' }; }
    },
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    chrome: { runtime: { onMessage: { addListener(callback) { listener = callback; } } } },
    setTimeout(callback, ms) {
      timeouts.push(ms);
      if (ms === 800) {
        styleAtWait.push({
          scrollBehavior: root.style.getPropertyValue('scroll-behavior'),
          scrollBehaviorPriority: root.style.getPropertyPriority('scroll-behavior'),
          overflowAnchor: root.style.getPropertyValue('overflow-anchor'),
          overflowAnchorPriority: root.style.getPropertyPriority('overflow-anchor')
        });
        if (growEveryWait) root.prepend(makeMessage(root, `older-${timeouts.length}`, 'user', 'More synthetic history.'));
      }
      callback();
      return 1;
    }
  });
  const source = fs.readFileSync(path.join(__dirname, '..', 'mistral-scraper.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'mistral-scraper.js' });
  return { listener, root, distractor, layout, timeouts, scrollWrites, styleAtWait };
}

async function extract(fixture) {
  assert.equal(typeof fixture.listener, 'function');
  return new Promise(resolve => {
    assert.equal(fixture.listener({ command: 'EXTRACT_CONVERSATION' }, {}, resolve), true);
  });
}

function startExtraction(fixture, callback) {
  const keptOpen = fixture.listener({ command: 'EXTRACT_CONVERSATION' }, {}, value => {
    callback?.(value);
  });
  assert.equal(keptOpen, true);
}

test('public extraction settles a scrollable no-growth history with one top write and no forced bottom jump', async () => {
  const fixture = makeFixture({ scrollTop: 420 });
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(response.data.messages.length, 8);
  assert.deepEqual(fixture.timeouts.filter(ms => ms === 800), [800, 800, 800]);
  assert.deepEqual(fixture.scrollWrites, [0, 420]);
  assert.equal(fixture.root.scrollTop, 420);
  assert.equal(response.data.metadata.coverage, undefined);
  assert.equal(fixture.root.style.getPropertyValue('scroll-behavior'), 'smooth');
  assert.equal(fixture.root.style.getPropertyPriority('scroll-behavior'), 'important');
  assert.equal(fixture.root.style.getPropertyValue('overflow-anchor'), 'auto');
  assert.equal(fixture.root.style.getPropertyPriority('overflow-anchor'), '');
});

test('public extraction skips history writes when the conversation is not scrollable', async () => {
  const fixture = makeFixture({ scrollHeight: 300, clientHeight: 240, scrollTop: 30 });
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(response.data.messages.length, 8);
  assert.deepEqual(fixture.timeouts.filter(ms => ms === 800), []);
  assert.deepEqual(fixture.scrollWrites, [30]);
  assert.equal(fixture.root.scrollTop, 30);
});

test('public extraction retains prepended history and expanded reasoning while restoring the visible message and CSS', async () => {
  const fixture = makeFixture({ scrollHeight: 1000, scrollTop: 400, historyOnTop: true, reasoning: true });
  const originalVisible = fixture.root.children.find(message => {
    const rect = message.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < fixture.root.clientHeight;
  });
  const originalOffset = originalVisible.getBoundingClientRect().top - fixture.root.getBoundingClientRect().top;
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(response.data.messages.length, 9);
  assert.ok(response.data.messages.some(message => message.content.includes('An older synthetic message.')));
  const assistant = response.data.messages.find(message => message.role === 'assistant' && message.content.includes('Synthetic text 3.'));
  assert.equal(assistant.thinking, 'Synthetic reasoning');
  assert.ok(fixture.scrollWrites.includes(0));
  assert.equal(fixture.scrollWrites.filter(value => value === 0).length, 1, 'the top position is written only once');
  assert.equal(originalVisible.getBoundingClientRect().top - fixture.root.getBoundingClientRect().top, originalOffset);
  assert.equal(fixture.styleAtWait[0].scrollBehavior, 'auto');
  assert.equal(fixture.styleAtWait[0].scrollBehaviorPriority, 'important');
  assert.equal(fixture.styleAtWait[0].overflowAnchor, 'none');
  assert.equal(fixture.styleAtWait[0].overflowAnchorPriority, 'important');
  assert.equal(fixture.root.style.getPropertyValue('scroll-behavior'), 'smooth');
  assert.equal(fixture.root.style.getPropertyPriority('scroll-behavior'), 'important');
  assert.equal(fixture.root.style.getPropertyValue('overflow-anchor'), 'auto');
  assert.equal(fixture.root.style.getPropertyPriority('overflow-anchor'), '');
});

test('public extraction uses the real message scroller and ignores an empty rounded-wrapper match', async () => {
  const fixture = makeFixture({ scrollHeight: 1000, scrollTop: 420 });
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(response.data.messages.length, 8);
  assert.equal(fixture.distractor.querySelectorAll('[data-message-author-role]').length, 0);
  assert.equal(fixture.root.scrollTop, 420);
  assert.deepEqual(fixture.scrollWrites, [0, 420]);
  assert.equal(fixture.distractor.scrollTop, 0);
});

test('public extraction reads already-mounted reasoning and never toggles open or alternate controls', async () => {
  const fixture = makeFixture({
    thinkingMessages: {
      3: {
        mountedReasoning: [{ id: 'shared-thinking', content: 'Synthetic already-mounted thinking.' }],
        thinkingButtons: [
          { state: 'open', targetId: 'shared-thinking' },
          { state: 'closed', targetId: 'shared-thinking' }
        ]
      }
    }
  });
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(fixture.root.thinkingClicks, 0);
  assert.equal(response.data.metadata.coverage, undefined);
  const assistant = response.data.messages.find(message => message.messageId === 'message-3');
  assert.equal(assistant.thinking, 'Synthetic already-mounted thinking.');
});

test('public extraction expands only known-closed controls with absent or empty reasoning and captures the text', async () => {
  const fixture = makeFixture({
    thinkingMessages: {
      1: { thinkingButtons: [{ state: 'closed', targetId: 'missing-thinking', content: 'Synthetic revealed thinking.' }] },
      3: {
        mountedReasoning: [{ id: 'empty-thinking', content: '' }],
        thinkingButtons: [{ state: 'closed', targetId: 'empty-thinking', content: 'Synthetic filled thinking.' }]
      }
    }
  });
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(fixture.root.thinkingClicks, 2);
  assert.equal(response.data.messages.find(message => message.messageId === 'message-1').thinking,
    'Synthetic revealed thinking.');
  assert.equal(response.data.messages.find(message => message.messageId === 'message-3').thinking,
    'Synthetic filled thinking.');
});

test('public extraction expands unknown-state controls only when absent or empty thinking needs hydration', async () => {
  const fixture = makeFixture({
    thinkingMessages: {
      1: { thinkingButtons: [{ state: 'unknown', content: 'Synthetic unknown-state thinking.' }] },
      3: {
        mountedReasoning: [{ id: 'unknown-empty-thinking', content: '' }],
        thinkingButtons: [{ state: 'unknown', targetId: 'unknown-empty-thinking', content: 'Synthetic unknown-empty thinking.' }]
      }
    }
  });
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(fixture.root.thinkingClicks, 2);
  assert.equal(response.data.messages.find(message => message.messageId === 'message-1').thinking,
    'Synthetic unknown-state thinking.');
  assert.equal(response.data.messages.find(message => message.messageId === 'message-3').thinking,
    'Synthetic unknown-empty thinking.');
});

test('public extraction fills empty associated reasoning while preserving readable sibling content', async () => {
  const fixture = makeFixture({
    thinkingMessages: {
      3: {
        mountedReasoning: [
          { id: 'ready-sibling', content: 'Synthetic readable sibling.' },
          { id: 'empty-sibling', content: '' }
        ],
        thinkingButtons: [{ state: 'closed', targetIds: ['ready-sibling', 'empty-sibling'],
          contents: ['Do not replace this.', 'Synthetic completed sibling.'] }]
      }
    }
  });
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(fixture.root.thinkingClicks, 1);
  assert.equal(response.data.messages.find(message => message.messageId === 'message-3').thinking,
    'Synthetic readable sibling.\n\nSynthetic completed sibling.');
});

test('public extraction hydrates an absent controlled sibling even when another target is readable', async () => {
  const fixture = makeFixture({
    thinkingMessages: {
      3: {
        mountedReasoning: [{ id: 'readable-target', content: 'Synthetic readable target.' }],
        thinkingButtons: [{ state: 'closed', targetIds: ['readable-target', 'absent-target'],
          contents: ['Do not replace this.', 'Synthetic hydrated absent target.'] }]
      }
    }
  });
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(fixture.root.thinkingClicks, 1);
  assert.equal(response.data.messages.find(message => message.messageId === 'message-3').thinking,
    'Synthetic readable target.\n\nSynthetic hydrated absent target.');
});

test('public extraction leaves unknown thinking-toggle state alone while preserving readable mounted thinking', async () => {
  const fixture = makeFixture({
    thinkingMessages: {
      3: {
        mountedReasoning: [{ id: 'legacy-thinking', content: 'Synthetic legacy thinking.' }],
        thinkingButtons: [{ state: 'unknown', content: 'Do not toggle.' }]
      }
    }
  });
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(fixture.root.thinkingClicks, 0);
  assert.equal(response.data.messages.find(message => message.messageId === 'message-3').thinking,
    'Synthetic legacy thinking.');
});

test('public extraction does not click unknown mixed-content controls that could collapse readable thinking', async () => {
  const fixture = makeFixture({
    thinkingMessages: {
      3: {
        mountedReasoning: [
          { id: 'unknown-ready-part', content: 'Synthetic readable before click.' },
          { id: 'unknown-empty-part', content: '' }
        ],
        thinkingButtons: [{ state: 'unknown', targetIds: ['unknown-ready-part', 'unknown-empty-part'],
          toggleOnClick: true }]
      }
    }
  });
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(fixture.root.thinkingClicks, 0);
  assert.equal(response.data.messages.find(message => message.messageId === 'message-3').thinking,
    'Synthetic readable before click.');
  assert.equal(response.data.metadata.coverage.partial, true);
  assert.match(response.data.metadata.warnings.join(' '), /explicitly associated Mistral thinking targets.*could not be safely toggled/i);
});

test('public extraction bounds continually growing history and marks retained capture partial', async () => {
  const fixture = makeFixture({ scrollHeight: 1000, scrollTop: 400, growEveryWait: true });
  const response = await extract(fixture);

  assert.equal(response.success, true, response.error);
  assert.equal(response.data.messages.length, 58, 'the captured messages survive the bounded history traversal');
  assert.equal(fixture.timeouts.filter(ms => ms === 800).length, 50);
  assert.equal(response.data.metadata.coverage.partial, true);
  assert.equal(response.data.metadata.coverage.complete, false);
  assert.match(response.data.metadata.warnings.join(' '), /attempt limit.*partial/i);
  assert.equal(fixture.root.style.getPropertyValue('scroll-behavior'), 'smooth');
  assert.equal(fixture.root.style.getPropertyValue('overflow-anchor'), 'auto');
});

test('public extraction errors still restore the initial viewport and inline scroll styles', async () => {
  const fixture = makeFixture({ scrollHeight: 1000, scrollTop: 400, throwOnTop: true });
  const response = await extract(fixture);

  assert.equal(response.success, false);
  assert.match(response.error, /Synthetic scroll failure/);
  assert.equal(fixture.root.scrollTop, 400);
  assert.equal(fixture.root.style.getPropertyValue('scroll-behavior'), 'smooth');
  assert.equal(fixture.root.style.getPropertyPriority('scroll-behavior'), 'important');
  assert.equal(fixture.root.style.getPropertyValue('overflow-anchor'), 'auto');
  assert.equal(fixture.root.style.getPropertyPriority('overflow-anchor'), '');
});

test('overlapping public extraction requests share one capture and restore the original viewport and CSS', async () => {
  const fixture = makeFixture({ scrollHeight: 1000, scrollTop: 400 });
  const first = extract(fixture);
  const second = extract(fixture);
  const [firstResponse, secondResponse] = await Promise.all([first, second]);

  assert.equal(firstResponse.success, true, firstResponse.error);
  assert.equal(secondResponse.success, true, secondResponse.error);
  assert.equal(firstResponse.data.messages.length, 8);
  assert.equal(secondResponse.data.messages.length, 8);
  assert.deepEqual(fixture.timeouts.filter(ms => ms === 800), [800, 800, 800], 'only one history traversal runs');
  assert.deepEqual(fixture.scrollWrites, [0, 400], 'only one scroll transaction runs');
  assert.equal(fixture.root.scrollTop, 400);
  assert.equal(fixture.root.style.getPropertyValue('scroll-behavior'), 'smooth');
  assert.equal(fixture.root.style.getPropertyPriority('scroll-behavior'), 'important');
  assert.equal(fixture.root.style.getPropertyValue('overflow-anchor'), 'auto');
  assert.equal(fixture.root.style.getPropertyPriority('overflow-anchor'), '');
});

test('a closed response channel does not keep the single-flight guard after cleanup', async () => {
  const fixture = makeFixture({ scrollHeight: 1000, scrollTop: 400 });
  startExtraction(fixture, () => { throw new Error('Response channel closed'); });
  const sharedResponse = await extract(fixture);
  assert.equal(sharedResponse.success, true, sharedResponse.error);

  await new Promise(resolve => setImmediate(resolve));
  const nextResponse = await extract(fixture);
  assert.equal(nextResponse.success, true, nextResponse.error);
  assert.equal(fixture.timeouts.filter(ms => ms === 800).length, 6, 'a later request starts a fresh capture');
  assert.equal(fixture.root.scrollTop, 400);
  assert.equal(fixture.root.style.getPropertyValue('scroll-behavior'), 'smooth');
  assert.equal(fixture.root.style.getPropertyValue('overflow-anchor'), 'auto');
});
