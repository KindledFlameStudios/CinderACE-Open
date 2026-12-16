'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('canonical CWS listing scopes claims and describes free exports', () => {
  const text = read('STORE_LISTING.md');
  assert.match(text, /13 platform adapters/i);
  assert.match(text, /Pi — text export was observed working in a tested scenario/i);
  assert.match(text, /one-to-one V2 Brave conversation/i);
  assert.match(text, /one unverified voice-note source/i);
  assert.doesNotMatch(text, /only exporter|ONLY tool|captures all of it/i);
  assert.doesNotMatch(text, /Kindroid's redesigned site and Qwen access remain unverified/i);
  assert.match(text, /cloud destinations are free/i);
  assert.doesNotMatch(text, /\$\d|Pro users|Upgrade to Pro/i);
  assert.match(text, /PDF remains a local\s+download/i);
  assert.match(text, /https:\/\/kindledflamestudios\.com\/privacy(?:\s|$)/i);
  const scripting = text.match(/\| `scripting` \|([^\n]+)\|/i)?.[1] || '';
  assert.match(scripting, /Perplexity guard/i);
  assert.match(scripting, /bundled reader/i);
  assert.match(scripting, /Kindroid V2/i);
  assert.match(scripting, /voice-note source/i);
  assert.match(scripting, /verified current chat and message rows/i);
  assert.doesNotMatch(scripting, /Perplexity export only/i);
});

test('shipped popup and worker have no payment UI, identity check or checkout endpoint', () => {
  const ui = read('popup.html') + read('popup.js') + read('settings.html') + read('settings.js');
  assert.doesNotMatch(ui, /🔒|pro-badge|upgrade-bar|kfs-login|kfs-password|isPro\b|PRO_FORMATS|PRO_DESTINATIONS/);
  const runtime = ui + read('background.js') + ['gdrive', 'dropbox', 'notion'].map(p => read(p + '-auth.js')).join('');
  assert.doesNotMatch(runtime, /check-license|create-checkout|checkout\.stripe|CHECK_PAID_STATUS|GET_INSTALL_ID|OPEN_PAYMENT_PAGE|LOGOUT_DEVICE|OPEN_LOGIN_PAGE|kfs_session|cinderaceInstallId/i);
  for (const provider of ['notion', 'google', 'dropbox']) {
    assert.ok(runtime.includes('/' + provider + '-token-exchange'));
  }
});
