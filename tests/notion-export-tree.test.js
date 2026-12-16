'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const NotionExport = require('../notion-export.js');

function conversationWithThinkingChildren(count) {
  return {
    title: 'Nested boundary',
    platform: 'test',
    messages: [{
      role: 'assistant',
      thinking: Array.from({ length: count }, (_, index) => `# Thought ${index + 1}`).join('\n')
    }]
  };
}

test('Notion preflight preserves all nested children at the supported 100-child boundary', async () => {
  let createRequests = 0;
  let pagePayload;
  const originalApiRequest = NotionExport.apiRequest;
  NotionExport.apiRequest = async (_endpoint, method, body) => {
    if (method === 'POST') {
      createRequests++;
      pagePayload = body;
    }
    return { id: 'created-page', url: 'https://notion.example/page' };
  };
  try {
    await NotionExport.createPage(conversationWithThinkingChildren(100), 'parent', 'token');
  } finally {
    NotionExport.apiRequest = originalApiRequest;
  }

  assert.equal(createRequests, 1);
  const thinking = pagePayload.children.find(block => block.type === 'toggle');
  assert.equal(thinking.toggle.children.length, 100);
  assert.equal(thinking.toggle.children[99].heading_1.rich_text[0].text.content, 'Thought 100');
});

test('Notion rejects a 101-child nested tree before any page creation', async () => {
  let apiRequests = 0;
  const originalApiRequest = NotionExport.apiRequest;
  NotionExport.apiRequest = async () => {
    apiRequests++;
    return { id: 'should-not-exist', url: 'https://notion.example/page' };
  };
  try {
    await assert.rejects(
      NotionExport.createPage(conversationWithThinkingChildren(101), 'parent', 'token'),
      /exceeds Notion’s 100-child nested content limit.*Nothing was sent.*Choose Download/i
    );
  } finally {
    NotionExport.apiRequest = originalApiRequest;
  }
  assert.equal(apiRequests, 0, 'the complete tree is validated before the POST /pages request');
});

test('Notion rejects a planned request over 1000 block elements before page creation', async () => {
  let apiRequests = 0;
  const originalApiRequest = NotionExport.apiRequest;
  NotionExport.apiRequest = async () => { apiRequests++; return {}; };
  const messages = Array.from({ length: 30 }, () => ({
    role: 'assistant',
    thinking: Array.from({ length: 80 }, (_, index) => `# Thought ${index}`).join('\n')
  }));
  try {
    await assert.rejects(
      NotionExport.createPage({ title: 'Block limit', messages }, 'parent', 'token'),
      /exceeds Notion’s 1000-block request limit.*Nothing was sent.*Choose Download/i
    );
  } finally {
    NotionExport.apiRequest = originalApiRequest;
  }
  assert.equal(apiRequests, 0);
});

test('Notion rejects a planned request over 500 KB before page creation', async () => {
  let apiRequests = 0;
  const originalApiRequest = NotionExport.apiRequest;
  NotionExport.apiRequest = async () => { apiRequests++; return {}; };
  const longHeading = 'x'.repeat(1900);
  const messages = Array.from({ length: 6 }, () => ({
    role: 'assistant',
    thinking: Array.from({ length: 50 }, () => `# ${longHeading}`).join('\n')
  }));
  try {
    await assert.rejects(
      NotionExport.createPage({ title: 'Payload limit', messages }, 'parent', 'token'),
      /exceeds Notion’s 500 KB request-size limit.*Nothing was sent.*Choose Download/i
    );
  } finally {
    NotionExport.apiRequest = originalApiRequest;
  }
  assert.equal(apiRequests, 0);
});

test('Notion rejects a third nested children level before any remote write', () => {
  const deep = { object: 'block', type: 'toggle', toggle: { children: [
    { object: 'block', type: 'toggle', toggle: { children: [
      { object: 'block', type: 'toggle', toggle: { children: [] } }
    ] } }
  ] } };
  assert.throws(
    () => NotionExport.validateBlockTree([deep]),
    /exceeds Notion’s 2-level nested block limit.*Nothing was sent.*Choose Download/i
  );
});
