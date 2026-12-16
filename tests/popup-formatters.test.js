// Source-linked tests: popup.js formatters (ACE-01).
// Loads the CURRENT popup.js + html-safe.js runtime sources into a vm sandbox
// (same order as popup.html) and probes the emitted HTML with hostile and
// benign inputs. No frozen copies.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadClassicBundle, evalInContext } = require('./helpers/load-classic.js');

function loadPopupFormatters() {
  const bundle = loadClassicBundle(['export-themes.js', 'html-safe.js', 'popup.js']);
  evalInContext(bundle.context, `
    globalThis.__T = {
      formatConversation: formatConversation,
      formatAsHTML: formatAsHTML,
      formatDiaryAsHTML: formatDiaryAsHTML,
      formatMemoryAsHTML: formatMemoryAsHTML,
      escapeHtml: escapeHtml,
      safeMediaUrl: safeMediaUrl,
      currentState: currentState
    };
  `);
  return bundle.sandbox.__T;
}

const XSTITLE = '"><img src=x onerror=alert(1)>';
const XSSPLAIN = '<script>alert("pwn")</script>';

function resetState(T) {
  T.currentState.user = 'User';
  T.currentState.ai = 'Assistant';
  T.currentState.exportTheme = 'default';
  T.currentState.threadName = '';
}

// ---------------------------------------------------------------------------
// formatAsHTML — conversation export
// ---------------------------------------------------------------------------

test('formatAsHTML neutralizes hostile title, platform and display names', () => {
  const T = loadPopupFormatters();
  resetState(T);
  T.currentState.user = '<b onmouseover=alert(2)>u</b>';
  T.currentState.ai = '<img src=x onerror=alert(3)>';
  const html = T.formatConversation(
    {
      metadata: { title: XSTITLE, platform: XSSPLAIN, date: '2026-09-10' },
      messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }]
    },
    'html',
    []
  );
  // Title must be inert in <title> and <h1>
  assert.ok(html.includes(`<title>${T.escapeHtml(XSTITLE)}</title>`));
  assert.ok(html.includes(`<h1>${T.escapeHtml(XSTITLE)}</h1>`));
  assert.ok(!html.includes('<img src=x'), 'raw img injection must not survive');
  // Platform is text-only context
  assert.ok(html.includes(`<strong>Platform:</strong> ${T.escapeHtml(XSSPLAIN)}`));
  assert.ok(!html.includes('<script>alert("pwn")</script>'));
  // Display names inert
  assert.ok(html.includes(T.escapeHtml(T.currentState.ai)));
  assert.ok(!html.includes('<img src=x onerror=alert(3)>'));
});

test('formatAsHTML escapes thinking, research, attachments and content; preserves literal entities', () => {
  const T = loadPopupFormatters();
  resetState(T);
  const fenced = '```js\nif (a < b && c > d) { /* <script> */ }\n```';
  const literalEntities = 'say &lt;b&gt;hi&lt;/b&gt; &amp; &quot;quoted&quot;';
  const html = T.formatConversation(
    {
      metadata: { title: 't', platform: 'claude', date: '' },
      messages: [
        {
          role: 'assistant',
          thinking: '</details><script>alert(4)</script>',
          research: '<img src=x onerror=alert(5)>',
          attachments: [
            { type: 'file', name: '"><svg onload=alert(6)>', extractedContent: '<script>alert(7)</script>' },
            { type: 'image', name: '<b>pic</b>.png' }
          ],
          content: `<a href="javascript:alert(8)">x</a>\n${fenced}\n${literalEntities}\n5 < 6`
        }
      ]
    },
    'html',
    []
  );
  assert.ok(!html.includes('<script>alert(4)</script>'), 'thinking must be inert');
  assert.ok(html.includes(T.escapeHtml('</details><script>alert(4)</script>')));
  assert.ok(!html.includes('<img src=x onerror=alert(5)>'), 'research must be inert');
  assert.ok(!html.includes('<svg onload=alert(6)>'), 'attachment name must be inert');
  assert.ok(!html.includes('<script>alert(7)</script>'), 'attachment content must be inert');
  assert.ok(!html.includes('<a href="javascript:alert(8)">'), 'content must be inert');
  // Fenced/code-like text survives escaped — nothing deleted
  assert.ok(html.includes(T.escapeHtml('if (a < b && c > d) { /* <script> */ }')));
  assert.ok(html.includes('```js'), 'fence markers preserved');
  // Literal entities preserved faithfully (&-first: &lt; stays readable as &lt;)
  assert.ok(html.includes('&amp;lt;b&amp;gt;hi&amp;lt;/b&amp;gt;'));
  assert.ok(html.includes('&amp;amp;'));
  assert.ok(html.includes('5 &lt; 6'), 'comparison text preserved, not deleted');
  assert.ok(html.includes('|'), 'pipe/table text preserved');
});

test('formatAsHTML keeps safe embedded image data and rejects dangerous media URLs', () => {
  const T = loadPopupFormatters();
  resetState(T);
  const conversation = {
    metadata: { title: 'media', platform: 'claude', date: '' },
    messages: [{ role: 'assistant', content: 'with image', images: [{ type: 'generated', url: 'https://cdn.example/a.png' }] }]
  };

  // Safe: locally embedded raster data URI is preserved (product needs it)
  const safeOut = T.formatConversation(conversation, 'html', [
    {
      messageIndex: 0, attachmentIndex: 0, kind: 'msg.images', occurrenceId: 'safe',
      base64: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
    }
  ]);
  assert.ok(safeOut.includes('<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="'));

  // Dangerous: data:text/html must never be emitted or replaced with a guessed path
  const htmlOut = T.formatConversation(conversation, 'html', [
    {
      messageIndex: 0, attachmentIndex: 0, kind: 'msg.images', occurrenceId: 'html-danger',
      base64: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='
    }
  ]);
  assert.ok(!htmlOut.includes('data:text/html'), 'data:text/html rejected');
  assert.match(htmlOut, /Image unavailable:/);
  assert.ok(!htmlOut.includes('images/image_001.png'));

  // Dangerous: javascript: scheme must never be emitted
  const jsOut = T.formatConversation(conversation, 'html', [{
    messageIndex: 0, attachmentIndex: 0, kind: 'msg.images', occurrenceId: 'js-danger',
    base64: 'javascript:alert(1)'
  }]);
  assert.ok(!jsOut.includes('javascript:'), 'javascript: scheme rejected');
  assert.match(jsOut, /Image unavailable:/);
  assert.ok(!jsOut.includes('images/image_001.png'));
});

test('formatAsHTML escapes image alt text without deleting ordinary names', () => {
  const T = loadPopupFormatters();
  resetState(T);
  const html = T.formatConversation(
    {
      metadata: { title: 'alt', platform: 'claude', date: '' },
      messages: [{ role: 'user', content: 'x', images: [{ type: 'uploaded', name: '"><script>alert(9)</script>' }] }]
    },
    'html',
    []
  );
  assert.ok(!html.includes('<script>alert(9)</script>'), 'alt text must be inert');
  assert.ok(html.includes(T.escapeHtml('"><script>alert(9)</script>')));
});

// ---------------------------------------------------------------------------
// formatDiaryAsHTML — diary export
// ---------------------------------------------------------------------------

test('formatDiaryAsHTML neutralizes hostile name and day title, keeps content + <br>', () => {
  const T = loadPopupFormatters();
  resetState(T);
  T.currentState.ai = XSSPLAIN;
  const evilDay = '"><img src=q onerror=alert(10)>';
  const html = T.formatDiaryAsHTML(
    [{ entryNumber: 1, content: '<b>bold</b> & &lt;entity&gt;\nsecond line' }],
    { dayTitle: evilDay, extractedAt: '2026-09-10T00:00:00Z' }
  );
  assert.ok(html.includes(`<title>${T.escapeHtml(T.currentState.ai)}'s Diary — ${T.escapeHtml(evilDay)}</title>`));
  assert.ok(!html.includes('<script>alert("pwn")</script>'), 'diary name must be inert');
  assert.ok(!html.includes('<img src=q onerror=alert(10)>'), 'day title must be inert');
  assert.ok(html.includes('<h1>🕯️ ' + T.escapeHtml(T.currentState.ai) + "'s Diary</h1>"));
  assert.ok(html.includes(`<div class="subtitle">${T.escapeHtml(evilDay)}</div>`));
  // Content escaped, newline → <br> still works, literal entities preserved
  assert.ok(html.includes(`${T.escapeHtml('<b>bold</b> & &lt;entity&gt;')}<br>`));
  assert.ok(html.includes('&amp;lt;entity&amp;gt;'));
  assert.ok(html.includes('second line'));
  assert.ok(!html.includes('<b>bold</b>'), 'raw markup must not survive');
});

test('formatDiaryAsHTML falls back to metadata.companionName and stays inert', () => {
  const T = loadPopupFormatters();
  resetState(T);
  T.currentState.ai = '';
  const html = T.formatDiaryAsHTML(
    [{ entryNumber: 1, content: 'entry' }],
    { companionName: '<i onmouseover=alert(11)>c</i>', dayTitle: 'Monday' }
  );
  assert.ok(!html.includes('<i onmouseover=alert(11)>'));
  assert.ok(html.includes(T.escapeHtml('<i onmouseover=alert(11)>c</i>')));
});

// ---------------------------------------------------------------------------
// formatMemoryAsHTML — memory export
// ---------------------------------------------------------------------------

test('formatMemoryAsHTML neutralizes hostile name, category and facts', () => {
  const T = loadPopupFormatters();
  resetState(T);
  T.currentState.ai = XSSPLAIN;
  const html = T.formatMemoryAsHTML(
    [
      {
        category: '"><i onmouseover=alert(12)>pref',
        factCount: 2,
        facts: ['likes <b>ember</b> tones & "warm" light', 'workday &lt;ritual&gt; starts at 9']
      }
    ],
    { extractedAt: '2026-09-10T00:00:00Z' }
  );
  assert.ok(html.includes(`<title>${T.escapeHtml(T.currentState.ai)}'s Memory</title>`));
  assert.ok(!html.includes('<script>alert("pwn")</script>'), 'memory name must be inert');
  assert.ok(!html.includes('<i onmouseover=alert(12)>'), 'category must be inert');
  assert.ok(html.includes(`<div class="category-title">${T.escapeHtml('"><i onmouseover=alert(12)>pref')}`));
  assert.ok(html.includes(`${T.escapeHtml('likes <b>ember</b> tones & "warm" light')}</div>`));
  assert.ok(html.includes('&amp;lt;ritual&amp;gt;'), 'literal entities preserved');
  assert.ok(!html.includes('<b>ember</b>'), 'raw markup must not survive');
});

test('formatMemoryAsHTML benign data renders intact', () => {
  const T = loadPopupFormatters();
  resetState(T);
  const html = T.formatMemoryAsHTML(
    [{ category: 'Preferences', factCount: 1, facts: ['Favorite theme: dusk'] }],
    {}
  );
  assert.ok(html.includes('<h1>🧠 Assistant\'s Memory</h1>'));
  assert.ok(html.includes('Favorite theme: dusk'));
  assert.ok(html.includes('Preferences'));
});
