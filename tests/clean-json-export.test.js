'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadClassicBundle, evalInContext } = require('./helpers/load-classic.js');

test('JSON UI labels the cleaned export while payload keys and current transforms stay unchanged', () => {
  const bundle = loadClassicBundle(['export-themes.js', 'html-safe.js', 'popup.js']);
  const parsed = JSON.parse(evalInContext(bundle.context, `formatAsJSON([
    { role: 'user', content: 'See [docs](https://example.test/path)', attachments: [{ extractedContent: 'omitted attachment' }] },
    { role: 'assistant', content: 'Answer', research: 'omitted research log' }
  ], { model: 'test' }, 'Thread', '2026-10-13', 'test', {})`));

  assert.equal(parsed.metadata.format_version, '1.0');
  assert.deepEqual(Object.keys(parsed.metadata), [
    'title', 'platform', 'date', 'model', 'exported_at', 'format_version', 'custom_names'
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.messages)), [
    { role: 'user', content: 'See docs' },
    { role: 'assistant', content: 'Answer' }
  ]);
  assert.ok(Object.hasOwn(parsed.metadata, 'custom_names'));

  const html = fs.readFileSync(path.join(__dirname, '..', 'popup.html'), 'utf8');
  assert.match(html, /JSON \(cleaned\)/);
  assert.match(html, /not a complete archive or a sole source for memory ingestion/i);
});
