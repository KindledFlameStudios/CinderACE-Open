// Shared HTML/PDF export-theme contract.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const themes = require('../export-themes.js');
const PDFLib = require('../pdf-lib.min.js');
global.PDFLib = PDFLib;
const pdfGenerator = require('../pdf-export.js');
const { loadClassicScript, loadClassicBundle, evalInContext, REPO_ROOT } = require('./helpers/load-classic.js');

const PLATFORM_TUPLES = {
  claude:      { accent: '#d97706', bg: '#0d0906', container: '#15100a', userBg: '#1a1208' },
  chatgpt:     { accent: '#10a37f', bg: '#0d1210', container: '#101a16', userBg: '#0c1a14' },
  gemini:      { accent: '#4285f4', bg: '#0a0e17', container: '#101826', userBg: '#0e1528' },
  grok:        { accent: '#1d9bf0', bg: '#0a0f15', container: '#0f1720', userBg: '#0c1520' },
  deepseek:    { accent: '#4f6ef7', bg: '#0a0c17', container: '#10132a', userBg: '#0e1228' },
  perplexity:  { accent: '#20b2aa', bg: '#0a1210', container: '#0f1a18', userBg: '#0c1815' },
  qwen:        { accent: '#6c5ce7', bg: '#0d0a17', container: '#14102a', userBg: '#120e28' },
  copilot:     { accent: '#0078d4', bg: '#0a0e15', container: '#0f1520', userBg: '#0c1320' },
  replika:     { accent: '#ff6b6b', bg: '#150a0a', container: '#1f1010', userBg: '#1a0c0c' },
  kindroid:    { accent: '#a855f7', bg: '#0f0a17', container: '#16102a', userBg: '#140e28' },
  nomi:        { accent: '#ec4899', bg: '#150a10', container: '#1f1018', userBg: '#1a0c14' },
  characterai: { accent: '#f59e0b', bg: '#100d06', container: '#18140a', userBg: '#16120a' },
  mistral:     { accent: '#ff7000', bg: '#100800', container: '#1a0f05', userBg: '#1c1008' },
  pi:          { accent: '#6b8e6b', bg: '#0a0f0a', container: '#101810', userBg: '#0e160e' }
};

function luminance(hex) {
  const channels = [0, 1, 2].map((i) => {
    const n = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(first, second) {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function contentStreams(bytes) {
  const raw = Buffer.from(bytes).toString('latin1');
  const streams = [];
  const expression = /stream\r?\n([\s\S]*?)endstream/g;
  let match;
  while ((match = expression.exec(raw))) {
    try { streams.push(zlib.inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1')); } catch {}
  }
  return streams;
}

function channel(hex) {
  return (parseInt(hex, 16) / 255).toString();
}

function pageFill(hex) {
  return `${channel(hex.slice(1, 3))} ${channel(hex.slice(3, 5))} ${channel(hex.slice(5, 7))} rg`;
}

test('theme registry is exact, frozen, and classic-script compatible', () => {
  assert.deepEqual(themes.knownThemes, ['default', 'dark', 'platform', 'cinderace']);
  assert.deepEqual(themes.knownPlatforms, Object.keys(PLATFORM_TUPLES));
  assert.equal(themes.knownPlatforms.length, 14);
  assert.equal(Object.isFrozen(themes.registry), true);
  assert.equal(Object.isFrozen(themes.platformTuples), true);
  assert.equal(Object.isFrozen(themes.resolve('default')), true);
  assert.equal(Object.isFrozen(themes.resolve('platform', 'claude')), true);
  const classic = loadClassicScript('export-themes.js');
  assert.equal(classic.sandbox.CinderACEExportThemes.resolve('dark').page, '#0D1117');
});

test('theme registry is deeply immutable', () => {
  const seen = new Set();
  function assertDeepFrozen(value, label) {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    assert.equal(Object.isFrozen(value), true, `${label} must be frozen`);
    for (const [key, child] of Object.entries(value)) {
      assertDeepFrozen(child, `${label}.${key}`);
    }
  }
  assertDeepFrozen(themes.registry, 'registry');
  assertDeepFrozen(themes.platformTuples, 'platformTuples');
  assert.throws(() => { themes.registry.default.page = '#000000'; }, TypeError);
  assert.throws(() => { themes.platformTuples.claude.accent = '#000000'; }, TypeError);
  assert.equal(themes.resolve('default').page, '#F3EEE6');
  assert.equal(themes.resolve('platform', 'claude').accent, '#d97706');
});

test('platform tuples remain exact and platform semantic tokens map faithfully', () => {
  for (const [platform, tuple] of Object.entries(PLATFORM_TUPLES)) {
    assert.deepEqual(themes.platformTuples[platform], tuple);
    const resolved = themes.resolve('platform', platform);
    assert.equal(resolved.page, tuple.bg);
    assert.equal(resolved.surface, tuple.container);
    assert.equal(resolved.header, tuple.container);
    assert.equal(resolved.userSurface, tuple.userBg);
    assert.equal(resolved.assistantSurface, tuple.container);
    assert.equal(resolved.accent, tuple.accent);
    assert.equal(resolved.codeBorder, tuple.accent);
  }
  assert.equal(themes.resolve('platform', 'unknown').page, '#090807');
});

test('resolution is strict for unknown, object, and prototype-looking inputs', () => {
  for (const invalid of [undefined, null, 42, {}, [], '__proto__', 'toString']) {
    assert.equal(themes.resolve(invalid).page, '#F3EEE6');
    assert.equal(themes.resolve('platform', invalid).page, '#090807');
  }
});

test('semantic pairings meet WCAG AA contrast', () => {
  const resolved = [];
  for (const name of ['default', 'dark', 'cinderace']) resolved.push(themes.resolve(name));
  for (const platform of themes.knownPlatforms) resolved.push(themes.resolve('platform', platform));
  for (const theme of resolved) {
    for (const [foreground, background] of [
      ['userName', 'userSurface'], ['assistantName', 'assistantSurface'],
      ['thinkingText', 'thinkingSurface'], ['researchText', 'researchSurface'],
      ['attachmentText', 'attachmentSurface'], ['codeText', 'codePanel']
    ]) {
      assert.ok(contrast(theme[foreground], theme[background]) >= 4.5,
        `${theme.name}: ${foreground}/${background} contrast`);
    }
  }
});

test('all HTML formatter families consume every shared theme and frozen platform provenance', () => {
  const bundle = loadClassicBundle(['export-themes.js', 'html-safe.js', 'popup.js']);
  evalInContext(bundle.context, `
    globalThis.__themeFormatters = {
      formatConversation: formatConversation,
      formatDiaryAsHTML: formatDiaryAsHTML,
      formatMemoryAsHTML: formatMemoryAsHTML
    };
  `);
  const formatters = bundle.sandbox.__themeFormatters;
  const conversation = {
    metadata: { title: 'Theme HTML Fixture', platform: 'mismatch', date: '2026-09-15' },
    messages: [{ role: 'user', content: 'prose', thinking: 'thinking', research: 'research',
      attachments: [{ name: 'notes.txt', extractedContent: 'attachment' }] }]
  };
  const semanticKeys = [
    'page', 'surface', 'header', 'ink', 'muted', 'footer', 'accent', 'userName',
    'userSurface', 'assistantSurface', 'assistantName', 'codePanel', 'codeText',
    'codeBorder', 'thinkingSurface', 'thinkingText', 'researchSurface', 'researchText',
    'attachmentSurface', 'attachmentText'
  ];
  for (const themeName of themes.knownThemes) {
    const html = formatters.formatConversation(conversation, 'html', [], {
      platform: 'claude', exportTheme: themeName, user: 'User', ai: 'Assistant'
    });
    const resolved = themes.resolve(themeName, 'claude');
    for (const key of semanticKeys) {
      assert.ok(html.includes(resolved[key]), `${themeName}: ordinary HTML must emit ${key}`);
    }
    assert.match(html, /Platform:<\/strong> claude/);
  }

  const fallback = formatters.formatConversation(conversation, 'html', [], {
    platform: 'unknown', exportTheme: 'platform'
  });
  assert.ok(fallback.includes(themes.resolve('platform', 'unknown').page),
    'unknown platform must use the CinderACE fallback palette');

  const diary = formatters.formatDiaryAsHTML(
    [{ entryNumber: 1, content: 'diary entry' }],
    { dayTitle: 'Monday', platform: 'mismatch' },
    { ai: 'Diary', platform: 'chatgpt', exportTheme: 'platform' }
  );
  assert.ok(diary.includes(themes.resolve('platform', 'chatgpt').page),
    'diary HTML must resolve from the override platform');
  assert.ok(diary.includes(themes.resolve('platform', 'chatgpt').assistantSurface),
    'diary HTML must consume semantic entry surfaces');

  const memory = formatters.formatMemoryAsHTML(
    [{ category: 'Facts', facts: ['memory fact'] }],
    { platform: 'mismatch' },
    { ai: 'Memory', platform: 'deepseek', exportTheme: 'platform' }
  );
  assert.ok(memory.includes(themes.resolve('platform', 'deepseek').page),
    'memory HTML must resolve from the override platform');
  assert.ok(memory.includes(themes.resolve('platform', 'deepseek').attachmentText),
    'memory HTML must consume semantic fact text');
});

test('HTML diary/memory text accents meet contrast on their actual surfaces', () => {
  const bundle = loadClassicBundle(['export-themes.js', 'html-safe.js', 'popup.js']);
  evalInContext(bundle.context, `
    globalThis.__contrastFormatters = {
      formatDiaryAsHTML: formatDiaryAsHTML,
      formatMemoryAsHTML: formatMemoryAsHTML
    };
  `);
  const formatters = bundle.sandbox.__contrastFormatters;
  const variants = themes.knownThemes.map((name) => [name, 'claude'])
    .concat(themes.knownPlatforms.map((platform) => ['platform', platform]));
  for (const [themeName, platform] of variants) {
    const theme = themes.resolve(themeName, platform);
    for (const surfaceName of ['header', 'surface', 'assistantSurface', 'userSurface']) {
      const surface = theme[surfaceName];
      assert.ok(themes.contrast(themes.getTextAccent(theme, surface), surface) >= 4.5,
        `${themeName}/${platform}: accent text on ${surfaceName}`);
      assert.ok(themes.contrast(themes.getTextColor(theme, surface, theme.footer), surface) >= 4.5,
        `${themeName}/${platform}: ordinary text on ${surfaceName}`);
    }
    const diary = formatters.formatDiaryAsHTML([{ entryNumber: 1, content: 'entry' }],
      { dayTitle: 'Monday', platform }, { ai: 'Diary', platform, exportTheme: themeName });
    const memory = formatters.formatMemoryAsHTML([{ category: 'Facts', facts: ['fact'] }],
      { platform }, { ai: 'Memory', platform, exportTheme: themeName });
    assert.ok(diary.includes(`.diary-header h1{font-family:system-ui,sans-serif;font-size:28px;font-weight:600;color:${themes.getTextAccent(theme, theme.header)}`));
    assert.ok(diary.includes(`.entry-header{font-family:system-ui,sans-serif;font-size:12px;color:${themes.getTextAccent(theme, theme.assistantSurface)}`));
    assert.ok(diary.includes(`.diary-footer{text-align:center;padding:30px 20px;margin-top:20px;border-top:1px solid ${theme.accent};font-family:system-ui,sans-serif;font-size:11px;color:${themes.getTextColor(theme, theme.surface, theme.footer)}`));
    assert.ok(memory.includes(`.category-title{font-family:system-ui,sans-serif;font-size:14px;font-weight:600;color:${themes.getTextAccent(theme, theme.assistantSurface)}`));
    assert.ok(memory.includes(`.memory-footer{text-align:center;padding:30px 20px;margin-top:20px;border-top:1px solid ${theme.accent};font-family:system-ui,sans-serif;font-size:11px;color:${themes.getTextColor(theme, theme.surface, theme.footer)}`));
  }
});

test('popup theme wiring removes local definitions and exposes the selector for HTML/PDF/bulk', () => {
  const popup = fs.readFileSync(path.join(REPO_ROOT, 'popup.js'), 'utf8');
  const html = fs.readFileSync(path.join(REPO_ROOT, 'popup.html'), 'utf8');
  for (const stale of ['EXPORT_THEMES', 'PLATFORM_COLORS', 'function getExportTheme']) {
    assert.equal(popup.includes(stale), false, `popup.js must not contain ${stale}`);
  }
  assert.match(html, /Export Theme \(HTML &amp; PDF\)/);
  const themesAt = html.indexOf('<script src="export-themes.js"></script>');
  const popupAt = html.indexOf('<script src="popup.js"></script>');
  assert.ok(themesAt !== -1 && themesAt < popupAt,
    'the shared theme registry is eager and available before popup code uses it');
  assert.equal(html.includes('<script src="pdf-export.js"></script>'), false,
    'the local PDF generator is loaded on demand');
  const pdfLibAt = popup.indexOf("loadExtensionScript('pdf-lib.min.js')");
  const fontkitAt = popup.indexOf("loadExtensionScript('fontkit.min.js')");
  const pdfExportAt = popup.indexOf("loadExtensionScript('pdf-export.js')");
  assert.ok(pdfLibAt !== -1 && fontkitAt !== -1 && pdfExportAt !== -1 &&
    pdfLibAt < pdfExportAt && fontkitAt < pdfExportAt,
    'generation libraries load locally before the on-demand PDF generator');
  assert.match(popup, /await ensurePdfExportRuntime\(needsPdfGeneration\)/,
    'PDF uses the loader contract before generation');
  assert.match(popup, /\['html', 'pdf', 'bulk'\]/,
    'initial and change-path visibility must include all three themed formats');
});

test('popup theme selector visibility follows state across normal and reset paths', () => {
  const bundle = loadClassicBundle(['export-themes.js', 'html-safe.js', 'export-core.js', 'popup.js']);
  evalInContext(bundle.context, `
    const __uiElement = () => ({
      style: { display: '' }, value: '', checked: false, disabled: false,
      textContent: '', classList: { add() {}, remove() {}, toggle() {} },
      addEventListener() {}, closest() { return null; }
    });
    elements.platformButtons = [];
    elements.themeSection = __uiElement();
    elements.exportThemeSelect = __uiElement();
    elements.userNameInput = __uiElement();
    elements.aiNameInput = __uiElement();
    elements.threadNameInput = __uiElement();
    elements.savePresetCheckbox = __uiElement();
    elements.includeImagesLabel = __uiElement();
    elements.diaryModeLabel = __uiElement();
    elements.includeAudioLabel = __uiElement();
    elements.themeToggle = __uiElement();
    elements.statusMessage = __uiElement();
    elements.exportButton = __uiElement();
    elements.formatRadios = ['markdown', 'html', 'pdf', 'bulk'].map((value, index) => {
      const radio = __uiElement();
      radio.value = value;
      radio.addEventListener = (name, callback) => {
        if (name === 'change') globalThis.__formatHandlers[index] = callback;
      };
      return radio;
    });
    globalThis.__formatHandlers = [];
    currentState.platform = 'claude';
    currentState.destination = 'download';
    currentState.tabUrl = '';
    currentState.savePreset = false;
    setupEventListeners();
    globalThis.__visibility = () => elements.themeSection.style.display;
  `);
  const visibility = bundle.sandbox.__visibility;
  for (const format of ['html', 'pdf', 'bulk']) {
    evalInContext(bundle.context, `currentState.format = '${format}'; updateUI();`);
    assert.equal(visibility(), 'block', `${format} should show the selector`);
  }
  evalInContext(bundle.context, "currentState.format = 'markdown'; updateUI();");
  assert.equal(visibility(), 'none', 'Markdown should hide the selector');
  evalInContext(bundle.context, '__formatHandlers[1]({});');
  assert.equal(visibility(), 'block', 'format-radio HTML changes should show the selector');
  evalInContext(bundle.context, '__formatHandlers[0]({});');
  assert.equal(visibility(), 'none', 'format-radio Markdown changes should hide the selector');

  evalInContext(bundle.context, "currentState.format = 'html'; enforceFormatDestinationCompatibility();");
  assert.equal(visibility(), 'block', 'HTML remains selectable with themes available');
  evalInContext(bundle.context, "currentState.format = 'pdf'; currentState.destination = 'gdrive'; enforceFormatDestinationCompatibility();");
  assert.equal(visibility(), 'none', 'compatibility reset to Markdown should hide the selector');
});

test('themed PDF pages begin with their background and reserve header/footer operators', async () => {
  const longCode = Array.from({ length: 110 }, (_, index) => `const line_${index} = ${index};`).join('\n');
  const conversation = {
    metadata: { title: 'Theme PDF Fixture', platform: 'mismatch', date: '2026-09-15' },
    platform: 'claude', names: { user: 'User', ai: 'Assistant' },
    messages: [{ role: 'user', content: `Prose\n\n\`\`\`javascript\n${longCode}\n\`\`\``, thinking: 'Think', research: 'Research', attachments: [{ name: 'file.txt', extractedContent: 'Attachment' }] }]
  };
  for (const [themeName, platform] of [['default', 'claude'], ['cinderace', 'claude'], ['platform', 'chatgpt']]) {
    const bytes = await pdfGenerator.generateConversationPdf(conversation, {
      exportTheme: themeName, platform
    });
    const parsed = await PDFLib.PDFDocument.load(bytes);
    const expectedPage = themes.resolve(themeName, platform).page;
    const streams = contentStreams(bytes).filter((stream) => stream.trimStart().startsWith('q\n'));
    assert.ok(parsed.getPageCount() > 1, `${themeName}: long code must paginate`);
    assert.equal(streams.length, parsed.getPageCount());
    assert.ok(streams.every((stream) => stream.trimStart().startsWith(`q\n${pageFill(expectedPage)}`)),
      `${themeName}: page background must be the first drawing operator`);
    assert.ok(streams.every((stream) => stream.includes('<43696E6465724143452041726368697665>')),
      `${themeName}: fixed archive footer must be present on every page`);
    assert.ok(streams.every((stream) => stream.includes('<5061676520')),
      `${themeName}: page numbering must be present on every page`);
    assert.ok(streams.some((stream) => stream.includes('9.5 Tf') && stream.includes('/Courier-')),
      `${themeName}: code must use Courier 9.5pt`);
  }
});
