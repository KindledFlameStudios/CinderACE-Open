'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

class FixtureText {
  constructor(text) { this.textContent = String(text); this.parentElement = null; }
  cloneNode() { return new FixtureText(this.textContent); }
}

class FixtureNode {
  constructor(tag, attrs = {}, text = '') {
    this.tagName = tag.toUpperCase();
    this.attributes = { ...attrs };
    this.children = [];
    this.parentElement = null;
    this._text = text;
    this.classList = (attrs.class || '').split(/\s+/).filter(Boolean);
  }
  append(child) { child.parentElement = this; this.children.push(child); return child; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this._text = String(value); this.children = []; }
  matches(selector) {
    if (selector.startsWith('.')) return this.classList.includes(selector.slice(1));
    const attr = selector.match(/^\[class\*="([^"]+)"\]$/);
    if (attr) return (this.attributes.class || '').includes(attr[1]);
    if (selector.startsWith('[')) return false;
    return this.tagName === selector.toUpperCase();
  }
  querySelectorAll(selector) {
    if (selector === ':scope > .ds-markdown') {
      return this.children.filter(child => child instanceof FixtureNode && child.matches('.ds-markdown'));
    }
    const selectors = selector.split(',').map(value => value.trim());
    const matches = node => selectors.some(part => node.matches(part));
    const result = [];
    const visit = node => {
      for (const child of node.children) {
        if (child instanceof FixtureNode && matches(child)) result.push(child);
        if (child instanceof FixtureNode) visit(child);
      }
    };
    visit(this);
    return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  contains(target) { return target === this || this.children.some(child => child instanceof FixtureNode && child.contains(target)); }
  cloneNode(deep) {
    const copy = new FixtureNode(this.tagName, this.attributes, this._text);
    if (deep) this.children.forEach(child => copy.append(child.cloneNode(true)));
    return copy;
  }
  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.children;
    const index = siblings.indexOf(this);
    if (index >= 0) siblings.splice(index, 1);
    this.parentElement = null;
  }
  insertAdjacentText(position, value) {
    if (position !== 'afterend' || !this.parentElement) return;
    const node = new FixtureText(value);
    const siblings = this.parentElement.children;
    node.parentElement = this.parentElement;
    siblings.splice(siblings.indexOf(this) + 1, 0, node);
  }
}

function fixtureMessages() {
  const msg = new FixtureNode('div', { class: 'ds-message' });
  const thinking = msg.append(new FixtureNode('div', { class: 'ds-thinking' }));
  thinking.append(new FixtureNode('span', {}, 'Thought for 2 seconds'));
  const thought = thinking.append(new FixtureNode('p'));
  thought.append(new FixtureNode('span', {}, 'Reasoning span['));
  thought.append(new FixtureNode('span', { class: 'ds-reference-text' }, '31'));
  thought.append(new FixtureNode('span', {}, '] sup['));
  thought.append(new FixtureNode('sup', {}, '47'));
  thought.append(new FixtureNode('span', {}, '] link['));
  thought.append(new FixtureNode('a', {}, '83'));
  thought.append(new FixtureNode('span', {}, ']'));
  thought.append(new FixtureNode('button', {}, 'control'));

  const markdown = msg.append(new FixtureNode('div', { class: 'ds-markdown' }));
  const para = markdown.append(new FixtureNode('p'));
  para.append(new FixtureNode('span', {}, 'SPAN['));
  para.append(new FixtureNode('span', {}, '42'));
  para.append(new FixtureNode('span', {}, '] LINK['));
  para.append(new FixtureNode('a', { class: 'ds-focus-ring' }, '17'));
  para.append(new FixtureNode('span', {}, '] SUP['));
  para.append(new FixtureNode('sup', {}, '2'));
  para.append(new FixtureNode('span', {}, '] '));
  para.append(new FixtureNode('span', { class: 'citation-note' }, 'ordinary citation note'));
  para.append(new FixtureNode('span', { class: 'reference-copy' }, 'reference wording'));
  para.append(new FixtureNode('span', { class: 'source-summary' }, 'source summary'));
  para.append(new FixtureNode('button', {}, 'copy control'));
  const user = new FixtureNode('div', { class: 'ds-message' });
  user.append(new FixtureNode('p', {}, 'USER_SPAN['));
  user.children[0].append(new FixtureNode('span', {}, '59'));
  user.children[0].append(new FixtureNode('span', {}, ']'));
  return [msg, user];
}

function getListener() {
  let listener;
  const doc = { title: 'Synthetic DeepSeek Fixture', querySelectorAll(selector) {
    return selector === '.ds-message' ? fixtureMessages() : [];
  } };
  const context = {
    document: doc,
    chrome: { runtime: { onMessage: { addListener(callback) { listener = callback; } } } }
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'deepseek-scraper.js'), 'utf8');
  vm.runInNewContext(source, context, { filename: 'deepseek-scraper.js' });
  return listener;
}

test('EXTRACT_CONVERSATION retains numeric and citation-class content in answer and reasoning', async () => {
  const listener = getListener();
  let response;
  assert.equal(listener({ command: 'EXTRACT_CONVERSATION' }, {}, value => { response = value; }), true);
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(response, 'listener should answer the extraction request');
  assert.ok(!response.error, response.error);
  assert.equal(response.messages.length, 2);
  const [message, userMessage] = response.messages;
  assert.equal(message.role, 'assistant');
  assert.equal(userMessage.role, 'user');
  assert.equal(response.metadata.messageCount, 2);
  assert.equal(response.metadata.thinkingExtracted, 1);
  assert.ok(message.content.includes('SPAN[42] LINK[17] SUP[2]'), message.content);
  assert.ok(userMessage.content.includes('USER_SPAN[59]'), userMessage.content);
  assert.ok(message.thinking.includes('span[31] sup[47] link[83]'), message.thinking);
  for (const value of ['ordinary citation note', 'reference wording', 'source summary']) {
    assert.ok(message.content.includes(value), `answer should retain ${value}`);
  }
  assert.ok(!message.content.includes('copy control'), 'UI button text remains excluded');
  assert.ok(!message.thinking.includes('control'), 'reasoning UI button text remains excluded');
});
