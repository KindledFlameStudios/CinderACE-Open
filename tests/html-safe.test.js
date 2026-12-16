// Unit tests for html-safe.js — the shared escape/allowlist helper (ACE-01).
// Requires the runtime file directly so tests exercise the shipped code.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const safe = require('../html-safe.js');

test('escapeHtml escapes &, <, > and both quote styles', () => {
  assert.equal(safe.escapeHtml('&'), '&amp;');
  assert.equal(safe.escapeHtml('<'), '&lt;');
  assert.equal(safe.escapeHtml('>'), '&gt;');
  assert.equal(safe.escapeHtml('"'), '&quot;');
  assert.equal(safe.escapeHtml("'"), '&#39;');
});

test('escapeHtml is &-first: literal entities in source are preserved faithfully', () => {
  // ARCH-06: the four characters "&lt;" in source must still read "&lt;"
  // after export, never silently decode to "<".
  assert.equal(safe.escapeHtml('&lt;script&gt;'), '&amp;lt;script&amp;gt;');
  assert.equal(safe.escapeHtml('&amp;'), '&amp;amp;');
  assert.equal(safe.escapeHtml('&quot;'), '&amp;quot;');
  // No double-escaping of already-produced output.
  assert.equal(safe.escapeHtml(safe.escapeHtml('<b>')), '&amp;lt;b&amp;gt;');
});

test('escapeHtml is safe in double- and single-quoted attribute contexts', () => {
  const probe = '"><img src=x onerror=alert(1)>';
  const out = safe.escapeHtml(probe);
  assert.equal(out, '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
  assert.ok(!/[<>"]/.test(out.replace(/&(lt|gt|quot|#39|amp);/g, '')));
  const probe2 = "' onmouseover='alert(1)";
  assert.equal(safe.escapeHtml(probe2), '&#39; onmouseover=&#39;alert(1)');
});

test('escapeHtml leaves benign prose, fenced code and tables intact', () => {
  const text = 'Fish & Chips — 5 < 6 > 4, "quoted" and `code` | table | row';
  const out = safe.escapeHtml(text);
  assert.ok(out.includes('Fish &amp; Chips'));
  assert.ok(out.includes('5 &lt; 6 &gt; 4'));
  assert.ok(out.includes('&quot;quoted&quot;'));
  assert.ok(out.includes('`code`'));
  assert.ok(out.includes('| table | row'));
  assert.ok(out.includes('—'));
});

test('escapeHtml coerces numbers and tolerates null/undefined', () => {
  assert.equal(safe.escapeHtml(42), '42');
  assert.equal(safe.escapeHtml(null), '');
  assert.equal(safe.escapeHtml(undefined), '');
});

test('safeMediaUrl accepts legitimate embedded image data (data:image/*)', () => {
  assert.equal(
    safe.safeMediaUrl('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='),
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
  );
  assert.equal(
    safe.safeMediaUrl('data:image/jpeg;base64,/9j/4AAQSkZJRg=='),
    'data:image/jpeg;base64,/9j/4AAQSkZJRg=='
  );
  assert.equal(
    safe.safeMediaUrl('data:image/gif;base64,R0lGODlhAQABAAAAADs='),
    'data:image/gif;base64,R0lGODlhAQABAAAAADs='
  );
  assert.equal(
    safe.safeMediaUrl('data:image/webp;base64,UklGRh4A'),
    'data:image/webp;base64,UklGRh4A'
  );
});

test('safeMediaUrl accepts bundled relative images/ paths only', () => {
  assert.equal(safe.safeMediaUrl('images/image_001.png'), 'images/image_001.png');
  assert.equal(safe.safeMediaUrl('images/image_012.jpg'), 'images/image_012.jpg');
  assert.equal(safe.safeMediaUrl('images/image_003.webp'), 'images/image_003.webp');
});

test('safeMediaUrl rejects dangerous schemes', () => {
  assert.equal(safe.safeMediaUrl('javascript:alert(1)'), null);
  assert.equal(safe.safeMediaUrl('JaVaScRiPt:alert(1)'), null);
  assert.equal(safe.safeMediaUrl('data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='), null);
  assert.equal(safe.safeMediaUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(safe.safeMediaUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), null);
  assert.equal(safe.safeMediaUrl('vbscript:msgbox(1)'), null);
  assert.equal(safe.safeMediaUrl('file:///C:/Windows/system32/config'), null);
  assert.equal(safe.safeMediaUrl('blob:https://example.com/uuid'), null);
});

test('safeMediaUrl rejects remote URLs, traversal and smuggling forms', () => {
  assert.equal(safe.safeMediaUrl('https://evil.example/payload'), null);
  assert.equal(safe.safeMediaUrl('http://evil.example/x.png'), null);
  assert.equal(safe.safeMediaUrl('ftp://host/x'), null);
  assert.equal(safe.safeMediaUrl('/etc/passwd'), null);
  assert.equal(safe.safeMediaUrl('../secret.png'), null);
  assert.equal(safe.safeMediaUrl('images/../../secret.png'), null);
  assert.equal(safe.safeMediaUrl('images/image.png?next=javascript:alert(1)'), null);
  assert.equal(safe.safeMediaUrl(' data:image/png;base64,iVBORw0KGgo='), null); // whitespace smuggling
  assert.equal(safe.safeMediaUrl(''), null);
  assert.equal(safe.safeMediaUrl(null), null);
  assert.equal(safe.safeMediaUrl(undefined), null);
  assert.equal(safe.safeMediaUrl(123), null);
});
