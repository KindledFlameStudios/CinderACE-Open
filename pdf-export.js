// pdf-export.js — Direct PDF generation for the PDF export format (ACE-05).
//
// Loaded as a classic script by popup.html BEFORE popup.js (after pdf-lib).
// Exposes window.CinderACEPdfExport and a Node-compatible module export so
// tests execute this exact runtime file, never a frozen copy.
//
// Replaces the retired print-preview flow entirely: choosing
// PDF + Download now generates REAL PDF bytes in the popup context and
// delivers them via chrome.downloads.download. There is no preview tab, no
// native print API, and no print dialog anywhere in this flow.
//
// Library provenance (ACE-05, vendored — no runtime npm dependency, no CDN):
//   - File: pdf-lib.min.js — the official UMD browser bundle of pdf-lib
//     v1.17.1 (https://github.com/Hopding/pdf-lib), MIT licensed.
//   - Source tarball: https://registry.npmjs.org/pdf-lib/-/pdf-lib-1.17.1.tgz
//     tarball SHA-256: a7cc1eaf12e41e612a7be581162a63b18118aefc01e90f6a1f35347b1f324a1c
//   - Vendored file SHA-256 (source-map trailer stripped):
//     edf01e3eaf21153b0643675006d0045cdbb9670a683afc18c1213a1a7269e04b
//   - License: pdf-lib.LICENSE.md (MIT, Copyright (c) 2019 Andrew Dillon),
//     shipped in the package alongside the bundle.
//
// UNICODE CONTRACT (honest, tested — never "universal"):
//   Ordinary text uses the PDF standard-font Helvetica family (WinAnsi
//   encoding). Its supported set is the WinAnsi character repertoire:
//   U+0020–U+007E, U+00A0–U+00FF, U+0152–U+0153, U+0160–U+0161, U+0178,
//   U+017D–U+017E, U+0192, U+02C6, U+02DC, U+2013–U+2014, U+2018–U+201A,
//   U+201C–U+201E, U+2020–U+2022, U+2026, U+2030, U+2039–U+203A, U+20AC,
//   U+2122. This covers common conversation text: ASCII, accented Latin
//   (é, ü, ñ …), curly quotes/apostrophes, dashes, ellipsis, bullets,
//   currency symbols and the trademark sign.
//   Other supported glyphs use local Noto Sans, Noto Sans Symbols, Noto Sans
//   Symbols 2, Noto Sans Mono and Noto Emoji outlines through the pinned
//   @pdf-lib/fontkit bundle. They remain searchable Unicode text in the PDF.
//   The font assets are fetched only from
//   this extension package, and only when the document needs them. Characters
//   absent from every bundled font still fail before PDF creation; text is
//   never silently deleted or rewritten. Complex script shaping and every
//   Unicode glyph are not claimed.
//
// IMAGE CONTRACT (bounded, fail-honest):
//   Safe PNG/JPEG images already fetched by the popup (via the page's own
//   FETCH_IMAGES bridge) are embedded when practical. Bounds: at most
//   MAX_PDF_IMAGES images per document, each at most MAX_IMAGE_BYTES bytes,
//   and at most MAX_TOTAL_MEDIA_BYTES across all images. Oversized or
//   undecodable media is skipped with a recorded warning — never a crash,
//   never corrupted output, never an execution risk (pdf-lib only decodes
//   image bytes; nothing is executed).
//
// BOUNDS (fail-honest, no magic numbers in callers): MAX_MESSAGES,
//   MAX_CHARS_PER_TEXT and MAX_TOTAL_TEXT_CHARS bound input work; exceeding
//   them fails generation with a clear message instead of producing a
//   truncated or silently incomplete PDF.
'use strict';

(function (root) {
  'use strict';

  var ThemeRef = root.CinderACEExportThemes;
  if (!ThemeRef && typeof require === 'function') {
    try { ThemeRef = require('./export-themes.js'); } catch (ignore) { /* browser */ }
  }

  var PDFLibRef = null;
  var FontkitRef = null;
  var fontAssetsPromise = null;

  function resolvePdfLib() {
    if (PDFLibRef && PDFLibRef.PDFDocument) return PDFLibRef;
    if (typeof PDFLib !== 'undefined' && PDFLib && PDFLib.PDFDocument) {
      PDFLibRef = PDFLib;
      return PDFLibRef;
    }
    return null;
  }

  function resolveFontkit() {
    if (FontkitRef && FontkitRef.create) return FontkitRef;
    if (root.fontkit && root.fontkit.create) {
      FontkitRef = root.fontkit;
      return FontkitRef;
    }
    if (typeof require === 'function') {
      try { FontkitRef = require('./fontkit.min.js'); } catch (ignore) { /* browser */ }
    }
    return FontkitRef && FontkitRef.create ? FontkitRef : null;
  }

  // Pinned Google Fonts OFL assets (licenses ship beside the TTFs):
  // https://github.com/google/fonts/tree/main/ofl/notosans
  // https://github.com/google/fonts/tree/main/ofl/notosanssymbols
  // https://github.com/google/fonts/tree/main/ofl/notosanssymbols2
  // https://github.com/google/fonts/tree/main/ofl/notosansmono
  // https://github.com/google/fonts/tree/main/ofl/notoemoji
  // The exact downloaded bytes are pinned in tests/pdf-export.test.js.
  var FONT_ASSETS = [
    { id: 'sans', path: 'fonts/NotoSans-wdth-wght.ttf' },
    { id: 'symbols', path: 'fonts/NotoSansSymbols-wght.ttf' },
    { id: 'symbols2', path: 'fonts/NotoSansSymbols2-Regular.ttf' },
    { id: 'mono', path: 'fonts/NotoSansMono-wdth-wght.ttf' },
    { id: 'emoji', path: 'fonts/NotoEmoji-wght.ttf' }
  ];

  async function readBundledFont(path) {
    if (typeof require === 'function' && typeof __dirname === 'string') {
      var fs = require('node:fs');
      var nodePath = require('node:path');
      return new Uint8Array(fs.readFileSync(nodePath.join(__dirname, path)));
    }
    if (!root.chrome || !root.chrome.runtime || typeof root.chrome.runtime.getURL !== 'function' ||
        typeof root.fetch !== 'function') {
      throw new Error('PDF Unicode font assets are unavailable in this extension context.');
    }
    var response = await root.fetch(root.chrome.runtime.getURL(path));
    if (!response || !response.ok) throw new Error('Bundled PDF font asset could not be loaded: ' + path);
    return new Uint8Array(await response.arrayBuffer());
  }

  function loadFontAssets() {
    if (!fontAssetsPromise) {
      fontAssetsPromise = (async function () {
        var kit = resolveFontkit();
        if (!kit) throw new Error('The bundled PDF Unicode font engine is unavailable.');
        return Promise.all(FONT_ASSETS.map(async function (asset) {
          var bytes = await readBundledFont(asset.path);
          var face = kit.create(bytes);
          return { id: asset.id, bytes: bytes, characters: new Set(face.characterSet) };
        }));
      })().catch(function (error) {
        fontAssetsPromise = null;
        throw error;
      });
    }
    return fontAssetsPromise;
  }

  // --- Bounds (single source of truth for every PDF limit) -------------------
  var LIMITS = {
    MAX_MESSAGES: 5000,            // per-document message cap
    MAX_CHARS_PER_TEXT: 100000,    // single field cap (content/thinking/…)
    MAX_TOTAL_TEXT_CHARS: 1500000, // whole-document text cap (~300+ pages)
    MAX_PDF_MEDIA_URLS: 60,        // media occurrences collected/fetched per document
    MAX_PDF_IMAGES: 30,            // embedded images per document
    MAX_IMAGE_BYTES: 5 * 1024 * 1024,
    MAX_TOTAL_MEDIA_BYTES: 25 * 1024 * 1024,
    MAX_IMAGE_WIDTH: 4096,
    MAX_IMAGE_HEIGHT: 4096,
    MAX_IMAGE_PIXELS: 16777216,
    MAX_MEDIA_FETCH_CONCURRENCY: 3,
    DOWNLOAD_FALLBACK_TIMEOUT_MS: 60000
  };

  // WinAnsi-supported code points, derived from the bundled standard fonts
  // and verified by tests (see tests/pdf-export.test.js).
  var WIN_ANSI_RANGES = [
    [0x20, 0x7E], [0xA0, 0xFF], [0x152, 0x153], [0x160, 0x161], [0x178, 0x178],
    [0x17D, 0x17E], [0x192, 0x192], [0x2C6, 0x2C6], [0x2DC, 0x2DC],
    [0x2013, 0x2014], [0x2018, 0x201A], [0x201C, 0x201E], [0x2020, 0x2022],
    [0x2026, 0x2026], [0x2030, 0x2030], [0x2039, 0x203A], [0x20AC, 0x20AC],
    [0x2122, 0x2122]
  ];

  // Control characters that are structural (newline, tab) never reach the
  // encoder as glyphs — wrapLine splits on newlines and the layout turns
  // tabs into spaces — so they are not "unsupported".
  var STRUCTURAL_CODE_POINTS = [0x09, 0x0A, 0x0D];

  function isWinAnsiCodePoint(cp) {
    if (STRUCTURAL_CODE_POINTS.indexOf(cp) !== -1) return true;
    for (var i = 0; i < WIN_ANSI_RANGES.length; i++) {
      var r = WIN_ANSI_RANGES[i];
      if (cp >= r[0] && cp <= r[1]) return true;
    }
    return false;
  }

  // Returns null when every code point of `text` is encodable, otherwise a
  // description of the first unsupported characters found (never rewritten,
  // never silently dropped).
  function findUnsupportedText(text, supports) {
    if (typeof text !== 'string' || text.length === 0) return null;
    var canEncode = typeof supports === 'function' ? supports : isWinAnsiCodePoint;
    for (var i = 0; i < text.length; i++) {
      var cp = text.codePointAt(i);
      if (!canEncode(cp)) {
        var chars = [];
        var seen = {};
        for (var j = i; j < text.length && chars.length < 5; ) {
          var cCode = text.codePointAt(j);
          var c = String.fromCodePoint(cCode);
          if (!canEncode(cCode) && !seen[cCode]) {
            seen[cCode] = true;
            chars.push('U+' + cCode.toString(16).toUpperCase() +
              (cCode >= 0x20 && cCode <= 0xFFFD ? " ('" + c + "')" : ''));
          }
          j += cCode >= 0x10000 ? 2 : 1;
        }
        return chars.join(', ');
      }
      // Skip the low surrogate of a surrogate pair.
      if (cp >= 0x10000) i++;
    }
    return null;
  }

  var graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

  function graphemes(text) {
    var source = String(text);
    return graphemeSegmenter
      ? Array.from(graphemeSegmenter.segment(source), function (part) { return part.segment; })
      : Array.from(source);
  }

  function fontSupportsCodePoint(cp, assets) {
    return isWinAnsiCodePoint(cp) || assets.some(function (asset) { return asset.characters.has(cp); });
  }

  function chooseFontId(cluster, assets) {
    var codePoints = Array.from(cluster, function (character) { return character.codePointAt(0); });
    if (codePoints.every(isWinAnsiCodePoint)) return 'standard';
    var emojiPresentation = codePoints.some(function (cp) {
      return cp === 0xFE0F || cp >= 0x1F000;
    });
    var order = emojiPresentation ? ['emoji', 'sans', 'symbols', 'symbols2', 'mono'] :
      ['sans', 'symbols', 'symbols2', 'mono', 'emoji'];
    for (var i = 0; i < order.length; i++) {
      var asset = assets.find(function (item) { return item.id === order[i]; });
      if (asset && codePoints.every(function (cp) { return asset.characters.has(cp); })) return asset.id;
    }
    return null;
  }

  function splitFontRuns(text, baseFont, assets, embedded) {
    if (!text || findUnsupportedText(text) === null) return [{ text: text, font: baseFont }];
    var runs = [];
    function append(piece, id) {
      var font = id === 'standard' ? baseFont : embedded[id];
      if (!font) throw new Error('PDF Unicode font was not embedded: ' + id);
      var previous = runs[runs.length - 1];
      if (previous && previous.font === font) previous.text += piece;
      else runs.push({ text: piece, font: font });
    }
    graphemes(text).forEach(function (cluster) {
      var id = chooseFontId(cluster, assets);
      if (id) { append(cluster, id); return; }
      // A variation selector can have a different font from its base glyph.
      // Keep both code points in the searchable PDF stream even then.
      Array.from(cluster).forEach(function (character) {
        var characterId = chooseFontId(character, assets);
        if (!characterId) {
          throw new Error('The bundled PDF fonts cannot encode ' + findUnsupportedText(character,
            function (cp) { return fontSupportsCodePoint(cp, assets); }));
        }
        append(character, characterId);
      });
    });
    return runs;
  }

  function fontFacade(baseFont, assets, embedded) {
    return {
      runs: function (text) { return splitFontRuns(String(text), baseFont, assets, embedded); },
      widthOfTextAtSize: function (text, size) {
        return splitFontRuns(String(text), baseFont, assets, embedded).reduce(function (sum, run) {
          return sum + run.font.widthOfTextAtSize(run.text, size);
        }, 0);
      }
    };
  }

  // --- Collision-safe filename ------------------------------------------------
  // Mirrors generateFilename's sanitization (ASCII word chars only, collapse
  // to underscores, bounded length) and ADDS a timestamp so two exports of
  // the same conversation never collide. `.pdf` extension is enforced.
  function buildPdfFilename(metadata, overrides, now) {
    var o = overrides || {};
    var rawTitle = (o.threadName !== undefined && o.threadName !== null && o.threadName !== '')
      ? o.threadName
      : ((metadata && metadata.title) || 'conversation');
    var title = String(rawTitle).replace(/[^a-zA-Z0-9]/g, '_').substring(0, 50);
    var d = now || new Date();
    var date = d.toISOString().split('T')[0];
    var stamp = ('0' + d.getHours()).slice(-2) +
      ('0' + d.getMinutes()).slice(-2) +
      ('0' + d.getSeconds()).slice(-2) +
      ('00' + d.getMilliseconds()).slice(-3);
    var entropy = '';
    try {
      if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
        var random = new Uint32Array(1);
        crypto.getRandomValues(random);
        entropy = random[0].toString(36).slice(-6);
      }
    } catch (e) { entropy = ''; }
    if (!entropy) entropy = Math.random().toString(36).slice(2, 8);
    return title + '_' + date + '_' + stamp + '_' + entropy + '.pdf';
  }

  // --- Line layout (shared by every text kind) --------------------------------
  var PAGE_W = 612;  // US Letter
  var PAGE_H = 792;
  var MARGIN = 56;
  var BODY_SIZE = 11;
  var LINE_LEAD = 15;
  var CONTENT_W = PAGE_W - MARGIN * 2;
  var MAX_INLINE_RECEIPT_HEIGHT = 144;

  function lineLeading(size) {
    return Math.max(size * 1.35, size + 2);
  }

  function wrapLine(font, text, size, width) {
    // Prefer word boundaries while preserving every source character,
    // including leading/repeated whitespace. Only oversized tokens are
    // hard-wrapped at grapheme boundaries.
    var lines = [];
    var source = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    for (var seg of source.split('\n')) {
      if (seg === '') { lines.push(''); continue; }
      // Tabs are structural whitespace represented as four spaces because
      // the standard PDF fonts have no tab glyph.
      var normalized = seg.replace(/\t/g, '    ');
      var current = '';
      for (var character of graphemes(normalized)) {
        var candidate = current + character;
        if (font.widthOfTextAtSize(candidate, size) <= width || current.length === 0) {
          current = candidate;
        } else {
          var breakAfter = -1;
          var units = graphemes(current);
          for (var unitIndex = units.length - 1; unitIndex >= 0; unitIndex--) {
            if (/^\s+$/u.test(units[unitIndex])) { breakAfter = unitIndex + 1; break; }
          }
          if (breakAfter > 0) {
            var beforeBreak = units.slice(0, breakAfter).join('');
            current = units.slice(breakAfter).join('');
            lines.push(beforeBreak);
            if (font.widthOfTextAtSize(current + character, size) <= width || current.length === 0) {
              current += character;
            } else {
              if (current) lines.push(current);
              current = character;
            }
          } else {
            lines.push(current);
            current = character;
          }
        }
      }
      lines.push(current);
    }
    return lines;
  }

  // Presentation fences are deliberately narrower than Markdown. Only a
  // line containing a standalone triple-backtick opener (with at most three
  // leading spaces and no backticks in its optional language info) can start
  // a code block. An unclosed opener is ordinary text, byte-for-byte apart
  // from the documented CRLF/tab layout normalization.
  function isCodeFenceOpening(line) {
    return /^ {0,3}```[^`]*$/.test(line);
  }

  function isCodeFenceClosing(line) {
    return /^ {0,3}```[ \t]*$/.test(line);
  }

  function parseContentBlocks(text) {
    var source = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    var lines = source.split('\n');
    var blocks = [];
    var ordinary = [];

    function flushOrdinary() {
      if (ordinary.length > 0) {
        blocks.push({ type: 'text', text: ordinary.join('\n') });
        ordinary = [];
      }
    }

    for (var i = 0; i < lines.length; i++) {
      if (!isCodeFenceOpening(lines[i])) {
        ordinary.push(lines[i]);
        continue;
      }
      var closing = -1;
      for (var j = i + 1; j < lines.length; j++) {
        if (isCodeFenceClosing(lines[j])) {
          closing = j;
          break;
        }
      }
      if (closing === -1) {
        // The opener and all following lines remain ordinary text when no
        // valid closing fence exists.
        ordinary.push.apply(ordinary, lines.slice(i));
        break;
      }
      flushOrdinary();
      blocks.push({ type: 'code', lines: lines.slice(i + 1, closing) });
      i = closing;
    }
    flushOrdinary();
    if (blocks.length === 0) blocks.push({ type: 'text', text: source });
    return blocks;
  }

  // The legacy parser above is intentionally frozen: callers depend on its
  // small { type: 'text'|'code' } vocabulary.  PDF export uses this separate
  // semantic parser so presentation punctuation never leaks into searchable
  // text. It recognizes heading levels 1–6, lists, quotes, rules, fenced code,
  // and delimiter-backed Markdown pipe tables. Its result is deeply immutable
  // and therefore safe to retain in a measured layout plan.
  function freezeValue(value, seen) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(value)) return value;
    var prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== Array.prototype) return value;
    var visited = seen || [];
    if (visited.indexOf(value) !== -1) return value;
    visited.push(value);
    Object.getOwnPropertyNames(value).forEach(function (key) {
      freezeValue(value[key], visited);
    });
    Object.freeze(value);
    return value;
  }

  function isStrictUri(uri) {
    if (typeof uri !== 'string' || uri.length < 1 || uri.length > 2048 || uri.indexOf('\\') !== -1) return false;
    for (var i = 0; i < uri.length; i++) {
      var cp = uri.charCodeAt(i);
      if (cp > 0x7E || cp < 0x21 || cp === 0x7F) return false;
    }
    if (!/^https?:\/\//i.test(uri)) return false;
    var authority = uri.slice(uri.indexOf('//') + 2).split(/[\/?#]/)[0];
    if (!authority || authority.indexOf('@') !== -1) return false;
    var host = authority;
    if (host.charAt(0) === '[') {
      var close = host.indexOf(']');
      if (close < 2 || (host.slice(close + 1) && !/^:\d+$/.test(host.slice(close + 1)))) return false;
    } else {
      var colon = host.lastIndexOf(':');
      if (colon !== -1) {
        if (!/^:\d+$/.test(host.slice(colon))) return false;
        host = host.slice(0, colon);
      }
      if (!host || host.indexOf(':') !== -1 || host.indexOf('[') !== -1 || host.indexOf(']') !== -1) return false;
    }
    return true;
  }

  function semanticTextRun(type, text, extra) {
    var run = { type: type, text: String(text) };
    if (extra) Object.keys(extra).forEach(function (key) { run[key] = extra[key]; });
    return run;
  }

  // Inline parsing is deliberately small.  A triple-backtick sequence that
  // is not a block fence remains literal, preserving the legacy fallback for
  // prose such as "INLINE ```literal```".  Invalid constructs are consumed as
  // literal text so a URL inside malformed markup cannot gain an annotation.
  function parseInlineRuns(text) {
    var source = String(text);
    var runs = [];
    var literal = '';
    function flushLiteral() {
      if (literal) { runs.push(semanticTextRun('text', literal)); literal = ''; }
    }
    function appendLiteral(value) { literal += value; }
    function appendLink(label, uri, bare) {
      flushLiteral();
      runs.push(semanticTextRun('link', label, { uri: uri, bare: !!bare }));
    }
    var i = 0;
    while (i < source.length) {
      if (source.slice(i, i + 3) === '```') {
        var tripleEnd = source.indexOf('```', i + 3);
        var tripleText = tripleEnd >= 0 ? source.slice(i, tripleEnd + 3) : source.slice(i);
        appendLiteral(tripleText);
        i += tripleText.length;
        continue;
      }
      if (source.charAt(i) === '`') {
        var codeEnd = source.indexOf('`', i + 1);
        if (codeEnd > i + 1 && source.slice(i + 1, codeEnd).indexOf('\n') === -1) {
          flushLiteral();
          runs.push(semanticTextRun('code', source.slice(i + 1, codeEnd)));
          i = codeEnd + 1;
          continue;
        }
        appendLiteral(source.slice(i));
        break;
      }
      if (source.charAt(i) === '[') {
        var labelEnd = source.indexOf(']', i + 1);
        if (labelEnd > i + 1 && source.charAt(labelEnd + 1) === '(') {
          var uriEnd = source.indexOf(')', labelEnd + 2);
          if (uriEnd < 0) {
            appendLiteral(source.slice(i));
            break;
          }
          var label = source.slice(i + 1, labelEnd);
          var uri = source.slice(labelEnd + 2, uriEnd);
          if (isStrictUri(uri)) appendLink(label, uri, false);
          else appendLiteral(source.slice(i, uriEnd + 1));
          i = uriEnd + 1;
          continue;
        }
      }
      var urlMatch = source.slice(i).match(/^https?:\/\/[^\s<>\[\]{}()"']+/i);
      if (urlMatch && isStrictUri(urlMatch[0])) {
        appendLink(urlMatch[0], urlMatch[0], true);
        i += urlMatch[0].length;
        continue;
      }
      appendLiteral(source.charAt(i));
      i++;
    }
    flushLiteral();
    return runs;
  }

  function splitMarkdownTableRow(line) {
    var source = String(line || '').trim();
    if (source.indexOf('|') < 0) return null;
    var cells = [];
    var value = '';
    var codeTicks = 0;
    for (var i = 0; i < source.length; i++) {
      var character = source.charAt(i);
      if (character === '\\' && i + 1 < source.length) {
        value += character + source.charAt(++i);
        continue;
      }
      if (character === '`') {
        var run = 1;
        while (source.charAt(i + run) === '`') run++;
        if (codeTicks === 0) codeTicks = run;
        else if (codeTicks === run) codeTicks = 0;
        value += source.slice(i, i + run);
        i += run - 1;
        continue;
      }
      if (character === '|' && codeTicks === 0) {
        cells.push(value.trim());
        value = '';
      } else value += character;
    }
    cells.push(value.trim());
    if (source.charAt(0) === '|') cells.shift();
    if (source.charAt(source.length - 1) === '|' && source.charAt(source.length - 2) !== '\\') cells.pop();
    if (cells.length < 2) return null;
    return cells.map(function (cell) { return cell.replace(/\\\|/g, '|'); });
  }

  function markdownTableAlignment(delimiterCells) {
    if (!Array.isArray(delimiterCells) || delimiterCells.length < 2) return null;
    var alignment = [];
    for (var i = 0; i < delimiterCells.length; i++) {
      var cell = delimiterCells[i].trim();
      if (!/^:?-{3,}:?$/.test(cell)) return null;
      var left = cell.charAt(0) === ':';
      var right = cell.charAt(cell.length - 1) === ':';
      alignment.push(left && right ? 'center' : (right ? 'right' : 'left'));
    }
    return alignment;
  }

  function markdownTableCellText(source) {
    var text = String(source || '');
    var output = '';
    var codeTicks = 0;
    for (var i = 0; i < text.length; i++) {
      var character = text.charAt(i);
      if (character === '\\' && i + 1 < text.length) {
        output += character + text.charAt(++i);
        continue;
      }
      if (character === '`') {
        var run = 1;
        while (text.charAt(i + run) === '`') run++;
        if (codeTicks === 0) codeTicks = run;
        else if (codeTicks === run) codeTicks = 0;
        output += text.slice(i, i + run);
        i += run - 1;
        continue;
      }
      if (codeTicks === 0) {
        var lineBreak = text.slice(i).match(/^<br\s*\/?\s*>/i);
        if (lineBreak) {
          output += '\n';
          i += lineBreak[0].length - 1;
          continue;
        }
      }
      output += character;
    }
    return output;
  }

  function decodeMarkdownTableEntities(text) {
    return String(text).replace(/&(?:amp|lt|gt|quot|#39|#92);/g, function (entity) {
      return ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#92;': '\\' })[entity];
    });
  }

  function parseDetailedContent(text, messageNumber) {
    var source = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    var lines = source.split('\n');
    var blocks = [];
    var diagnostics = [];
    var ordinary = [];
    var number = Number.isFinite(Number(messageNumber)) ? Number(messageNumber) : 1;

    function paragraph(value) {
      return { type: 'paragraph', text: value, runs: parseInlineRuns(value) };
    }
    function flushParagraph() {
      if (ordinary.length === 0) return;
      var value = ordinary.join('\n');
      if (value.trim() !== '') blocks.push(paragraph(value));
      ordinary = [];
    }
    function flushOrdinary() {
      if (ordinary.length === 0) return;
      var pending = [];
      function flushPending() {
        if (pending.length) {
          var value = pending.join('\n');
          if (value.trim() !== '') blocks.push(paragraph(value));
          pending = [];
        }
      }
      function markerKind(line) {
        var heading = line.match(/^ {0,3}(#{1,6})[ ]+(.+)$/);
        if (heading && heading[2].trim() !== '') return { type: 'heading', level: heading[1].length, text: heading[2] };
        var trimmed = line.trim();
        var rule = trimmed.match(/^([-*_])(?:[ ]*\1){2,}[ ]*$/);
        if (rule) return { type: 'rule' };
        var unordered = line.match(/^( {0,8})([-*+])[ ]+(.+)$/);
        if (unordered && unordered[3].trim() !== '') return {
          type: 'listItem', ordered: false, indent: Math.floor(unordered[1].length / 2), marker: unordered[2], text: unordered[3]
        };
        var ordered = line.match(/^( {0,8})(\d{1,6})\.[ ]+(.+)$/);
        if (ordered && ordered[3].trim() !== '') return {
          type: 'listItem', ordered: true, indent: Math.floor(ordered[1].length / 2), marker: ordered[2], text: ordered[3]
        };
        var quote = line.match(/^ {0,3}> ?(.*)$/);
        if (quote) return { type: 'quoteLine', text: quote[1] };
        return null;
      }
      var list = null;
      var quote = null;
      function flushList() {
        if (list) {
          flushPending();
          blocks.push({ type: 'list', ordered: list.ordered, items: list.items });
          list = null;
        }
      }
      function flushQuote() {
        if (quote) {
          flushPending();
          blocks.push({ type: 'quote', lines: quote.lines });
          quote = null;
        }
      }
      function flushAll() { flushList(); flushQuote(); flushPending(); }
      for (var index = 0; index < ordinary.length; index++) {
        var line = ordinary[index];
        var kind = markerKind(line);
        var tableHeader = splitMarkdownTableRow(line);
        var tableDelimiters = index + 1 < ordinary.length ? markdownTableAlignment(splitMarkdownTableRow(ordinary[index + 1])) : null;
        if (tableHeader && tableDelimiters && tableHeader.length === tableDelimiters.length) {
          var tableRows = [{ cells: tableHeader, header: true }];
          var tableRowIndex = index + 2;
          while (tableRowIndex < ordinary.length) {
            var cells = splitMarkdownTableRow(ordinary[tableRowIndex]);
            if (!cells || cells.length !== tableHeader.length) break;
            tableRows.push({ cells: cells, header: false });
            tableRowIndex++;
          }
          if (tableRows.length > 1) {
            flushAll();
            blocks.push({ type: 'table', alignments: tableDelimiters, rows: tableRows.map(function (row) {
              return { header: row.header, cells: row.cells.map(function (cell) {
                var value = markdownTableCellText(cell);
                var runs = parseInlineRuns(value).map(function (run) {
                  var decoded = Object.assign({}, run, { text: decodeMarkdownTableEntities(run.text) });
                  if (run.uri) decoded.uri = decodeMarkdownTableEntities(run.uri);
                  if (run.type === 'link' && !isStrictUri(decoded.uri)) {
                    return semanticTextRun('text', run.bare ? decoded.uri :
                      '[' + decoded.text + '](' + decoded.uri + ')');
                  }
                  return decoded;
                });
                return { text: runs.map(function (run) { return run.text; }).join(''), runs: runs };
              }) };
            }) });
            index = tableRowIndex - 1;
          } else {
            pending.push(line);
          }
        } else if (kind && kind.type === 'heading') {
          flushAll();
          blocks.push({ type: 'heading', level: kind.level, text: kind.text, runs: parseInlineRuns(kind.text) });
        } else if (kind && kind.type === 'rule') {
          flushAll();
          blocks.push({ type: 'rule' });
        } else if (kind && kind.type === 'listItem') {
          flushQuote();
          flushPending();
          if (!list || list.ordered !== kind.ordered || list.indent !== kind.indent) {
            flushList(); list = { ordered: kind.ordered, indent: kind.indent, items: [] };
          }
          list.items.push({ marker: kind.marker, indent: kind.indent, text: kind.text, runs: parseInlineRuns(kind.text) });
        } else if (kind && kind.type === 'quoteLine') {
          flushList();
          flushPending();
          if (!quote) quote = { lines: [] };
          quote.lines.push({ text: kind.text, runs: parseInlineRuns(kind.text) });
        } else {
          flushList();
          flushQuote();
          pending.push(line);
        }
      }
      flushAll();
      ordinary = [];
    }

    for (var i = 0; i < lines.length; i++) {
      if (!isCodeFenceOpening(lines[i])) { ordinary.push(lines[i]); continue; }
      var closing = -1;
      for (var j = i + 1; j < lines.length; j++) {
        if (isCodeFenceClosing(lines[j])) { closing = j; break; }
      }
      if (closing < 0) {
        flushOrdinary();
        var suffix = lines.slice(i).join('\n');
        if (suffix.trim() !== '') blocks.push({ type: 'paragraph', text: suffix,
          runs: [semanticTextRun('text', suffix)], literalSuffix: true });
        var diagnostic = 'Message ' + number + ': unclosed code fence preserved as text';
        if (diagnostics.indexOf(diagnostic) < 0) diagnostics.push(diagnostic);
        break;
      }
      flushOrdinary();
      var opener = lines[i].replace(/^ {0,3}/, '');
      var info = opener.slice(3).trim();
      var token = info ? info.split(/\s+/)[0] : '';
      var code = { type: 'code', lines: lines.slice(i + 1, closing) };
      if (token.length >= 1 && token.length <= 24) code.language = token;
      blocks.push(code);
      i = closing;
    }
    flushOrdinary();
    if (blocks.length === 0) blocks.push(paragraph(source));
    return freezeValue({ blocks: blocks, diagnostics: diagnostics });
  }

  // --- Block building: layout-neutral content model ---------------------------

  function countChars(s) { return typeof s === 'string' ? s.length : 0; }

  function metadataDate(metadata) {
    var md = metadata || {};
    return md.date || md.exportDate || md.extractedAt || md.createdAt || md.timestamp;
  }

  // Collects the text that will be drawn so the preflight can validate it
  // before any PDF byte is produced.
  function gatherTexts(data) {
    var texts = [];
    var md = data.metadata || {};
    texts.push(String(md.title || 'Untitled Conversation'));
    texts.push(String(md.platform || 'unknown'));
    if (md.model) texts.push(String(md.model));
    var date = metadataDate(md);
    if (date) texts.push(String(date));
    var names = data.names || {};
    texts.push(String(names.user || 'User'));
    texts.push(String(names.ai || 'Assistant'));
    var msgs = Array.isArray(data.messages) ? data.messages : [];
    for (var i = 0; i < msgs.length; i++) {
      var msg = msgs[i] || {};
      texts.push(String(msg.role || msg.sender || 'unknown'));
      texts.push(String(msg.content || msg.text || ''));
      if (msg.thinking) texts.push(String(msg.thinking));
      if (msg.research) texts.push(String(msg.research));
      var atts = msg.attachments || [];
      for (var a = 0; a < atts.length; a++) {
        texts.push(String(atts[a].name || atts[a].type || 'file'));
        if (atts[a].extractedContent) texts.push(String(atts[a].extractedContent));
      }
    }
    texts.push('Generated by CinderACE - local direct PDF export');
    return texts;
  }

  function preflight(data, messages, deferEncodingCheck) {
    var problems = [];
    var totalChars = 0;
    var texts = gatherTexts(data);
    for (var t = 0; t < texts.length; t++) {
      var s = texts[t];
      if (countChars(s) > LIMITS.MAX_CHARS_PER_TEXT) {
        problems.push('A single field exceeds ' + LIMITS.MAX_CHARS_PER_TEXT +
          ' characters and cannot fit the PDF bounds.');
        continue;
      }
      totalChars += countChars(s);
      var bad = deferEncodingCheck ? null : findUnsupportedText(s);
      if (bad) {
        problems.push('This conversation contains characters the bundled PDF ' +
          'fonts cannot encode: ' + bad + '. The export was stopped so no ' +
          'glyphs are lost — export a different format, or remove those ' +
          'characters.');
        break; // first report is the actionable one
      }
    }
    if (messages.length > LIMITS.MAX_MESSAGES) {
      problems.push('This conversation has ' + messages.length + ' messages; ' +
        'the PDF export supports up to ' + LIMITS.MAX_MESSAGES + '.');
    }
    if (totalChars > LIMITS.MAX_TOTAL_TEXT_CHARS) {
      problems.push('This conversation is ' + totalChars + ' characters; ' +
        'the PDF export supports up to ' + LIMITS.MAX_TOTAL_TEXT_CHARS + '.');
    }
    return { ok: problems.length === 0, problems: problems, totalChars: totalChars };
  }

  // --- Media preflight ---------------------------------------------------------

  function mediaOccurrenceLabel(record, fallbackIndex) {
    if (record && typeof record.displayLabel === 'string' && record.displayLabel) {
      return record.displayLabel;
    }
    if (record && record.occurrenceId) return String(record.occurrenceId);
    var ordinal = record && (record.ordinal || record.occurrenceOrdinal);
    if (!Number.isFinite(Number(ordinal)) || Number(ordinal) < 1) ordinal = fallbackIndex + 1;
    var messageIndex = record && record.messageIndex;
    return (messageIndex === null || messageIndex === undefined || Number(messageIndex) < 0
      ? 'Conversation image ' : 'Message image ') + Number(ordinal);
  }

  function humanMediaLabel(record, fallbackIndex) {
    var ordinal = record && (record.ordinal || record.occurrenceOrdinal);
    if (!Number.isFinite(Number(ordinal)) || Number(ordinal) < 1) ordinal = fallbackIndex + 1;
    var messageIndex = record && record.messageIndex;
    return (messageIndex === null || messageIndex === undefined || Number(messageIndex) < 0
      ? 'Conversation image ' : 'Message image ') + Number(ordinal);
  }

  function mediaCaption(record) {
    if (!record || typeof record !== 'object') return '';
    if (typeof record.caption === 'string' && record.caption.trim() !== '') return record.caption;
    var fields = ['alt', 'description', 'prompt', 'name'];
    for (var i = 0; i < fields.length; i++) {
      var value = record[fields[i]];
      if (typeof value === 'string' && value.trim() !== '') return value;
    }
    return '';
  }

  // The popup and all content/background bridges load media-fetch.js. Keep
  // this preflight on that exact structural validator so standard HTML/MD ZIP
  // packaging and direct PDF generation cannot disagree about PNG validity.
  // Unrestricted dimension options here preserve the later, user-facing PDF
  // pixel-bound receipt instead of turning an oversized image into a generic
  // structural failure.
  function validateImageStructure(bytes, mimeType) {
    var mediaFetch = root.CinderACEMediaFetch;
    if (!mediaFetch || typeof mediaFetch.validateImageBytes !== 'function') {
      return { ok: false, error: 'shared bounded image validator unavailable' };
    }
    try {
      return {
        ok: true,
        info: mediaFetch.validateImageBytes(bytes, mimeType, {
          maxBytes: 9007199254740991,
          maxTotalBytes: 9007199254740991,
          maxWidth: 4294967295,
          maxHeight: 4294967295,
          maxPixels: 9007199254740991
        })
      };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  }

  function readPngDimensions(bytes) {
    var validation = validateImageStructure(bytes, 'image/png');
    return validation.ok ? validation.info : null;
  }

  function readJpegDimensions(bytes) {
    var validation = validateImageStructure(bytes, 'image/jpeg');
    return validation.ok ? validation.info : null;
  }

  function dimensionsWithinBounds(dimensions) {
    return !!dimensions && dimensions.width > 0 && dimensions.height > 0 &&
      dimensions.width <= LIMITS.MAX_IMAGE_WIDTH && dimensions.height <= LIMITS.MAX_IMAGE_HEIGHT &&
      dimensions.width * dimensions.height <= LIMITS.MAX_IMAGE_PIXELS;
  }

  // Validates and buckets fetched media. Input entries carry explicit source
  // records (messageIndex, attachmentIndex, kind, URL, occurrenceId), so
  // duplicate URLs and metadata/attachment images cannot be remapped by a
  // global positional index. Returns { images, skips, totalBytes }.
  function preflightMedia(fetchedImages) {
    var result = { images: [], skips: [], totalBytes: 0 };
    if (!Array.isArray(fetchedImages)) return result;
    for (var i = 0; i < fetchedImages.length; i++) {
      var img = fetchedImages[i] || {};
      var record = (img.record && typeof img.record === 'object') ? img.record : img;
      var label = mediaOccurrenceLabel(record, i);
      if (img.error) { result.skips.push(label + ': fetch error (' + img.error + ')'); continue; }
      if (result.images.length >= LIMITS.MAX_PDF_IMAGES) {
        result.skips.push(label + ': the ' + LIMITS.MAX_PDF_IMAGES +
          '-image-per-PDF bound was reached');
        continue;
      }
      var dataUrl = typeof img.base64 === 'string' ? img.base64 : '';
      var dataMatch = dataUrl.match(/^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]*={0,2})$/i);
      if (!dataMatch) { result.skips.push(label + ': invalid PNG/JPEG base64 data URL'); continue; }
      var mimeType = dataMatch[1].toLowerCase();
      var declaredType = String(img.type || '').toLowerCase().split(';')[0];
      if (declaredType && declaredType !== mimeType) {
        result.skips.push(label + ': data URL MIME does not match response type');
        continue;
      }
      var b64 = dataMatch[2];
      var estimatedBytes = Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0));
      if (estimatedBytes > LIMITS.MAX_IMAGE_BYTES) {
        result.skips.push(label + ': encoded image exceeds ' + LIMITS.MAX_IMAGE_BYTES + ' bytes');
        continue;
      }
      var bytes;
      try {
        bytes = Uint8Array.from(atob(b64), function (ch) { return ch.charCodeAt(0); });
      } catch (e) {
        result.skips.push(label + ': undecodable data');
        continue;
      }
      if (!bytes || bytes.length === 0) {
        result.skips.push(label + ': undecodable data');
        continue;
      }
      if (bytes.length > LIMITS.MAX_IMAGE_BYTES) {
        result.skips.push(label + ': too large (' + bytes.length +
          ' bytes, limit ' + LIMITS.MAX_IMAGE_BYTES + ')');
        continue;
      }
      if (result.totalBytes + bytes.length > LIMITS.MAX_TOTAL_MEDIA_BYTES) {
        result.skips.push(label + ': the ' + LIMITS.MAX_TOTAL_MEDIA_BYTES +
          '-byte total media bound was reached');
        continue;
      }
      var validation = validateImageStructure(bytes, mimeType);
      if (!validation.ok) {
        result.skips.push(label + ': ' + validation.error);
        continue;
      }
      var dimensions = validation.info;
      if (!dimensionsWithinBounds(dimensions)) {
        result.skips.push(label + ': pixel dimensions exceed ' + LIMITS.MAX_IMAGE_WIDTH + 'x' +
          LIMITS.MAX_IMAGE_HEIGHT + ' / ' + LIMITS.MAX_IMAGE_PIXELS + ' pixels');
        continue;
      }
      var ordinal = record.ordinal || record.occurrenceOrdinal || i + 1;
      result.images.push(Object.assign({}, record, {
        sourceIndex: i, ordinal: Number(ordinal), occurrenceOrdinal: Number(ordinal),
        displayLabel: typeof record.displayLabel === 'string' && record.displayLabel
          ? record.displayLabel : humanMediaLabel(record, i), caption: mediaCaption(record) || mediaCaption(img),
        sourceUrl: isStrictUri(record.url || img.url) ? (record.url || img.url) : '',
        bytes: bytes, type: mimeType, width: dimensions.width, height: dimensions.height
      }));
      result.totalBytes += bytes.length;
    }
    return result;
  }

  function hexLuminance(hex) {
    var channels = [0, 1, 2].map(function (index) {
      var n = parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16) / 255;
      return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }

  function hexContrast(first, second) {
    var a = hexLuminance(first);
    var b = hexLuminance(second);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }

  function chooseLinkColor(theme, surfaceHex, isUser) {
    if (hexContrast(theme.accent, surfaceHex) >= 4.5) return theme.accent;
    if (isUser && hexContrast(theme.userName, surfaceHex) >= 4.5) return theme.userName;
    return theme.ink;
  }

  function annotationCapability(lib) {
    var pageProto = lib && lib.PDFPageLeaf && lib.PDFPageLeaf.prototype;
    return !!(lib && lib.PDFName && typeof lib.PDFName.of === 'function' &&
      lib.PDFString && typeof lib.PDFString.of === 'function' &&
      lib.PDFArray && typeof lib.PDFArray.withContext === 'function' &&
      lib.PDFDict && typeof lib.PDFDict.withContext === 'function' &&
      lib.PDFNumber && typeof lib.PDFNumber.of === 'function' &&
      pageProto && typeof pageProto.addAnnot === 'function');
  }

  // The only annotation writer.  It validates before touching the page and
  // appends through PDFPageLeaf.addAnnot, which preserves an existing /Annots
  // array.  A false result is deliberately fail-closed.
  function appendLinkAnnotation(pdf, page, rectangle, uri) {
    var lib = resolvePdfLib();
    if (!annotationCapability(lib) || !pdf || !page || !page.node ||
        !isStrictUri(uri) || !rectangle) return false;
    if (page.doc && page.doc !== pdf) return false;
    if (!page.node.context || page.node.context !== pdf.context) return false;
    if (page.ref && pdf.context && typeof pdf.context.lookup === 'function') {
      try {
        if (pdf.context.lookup(page.ref) !== page.node) return false;
      } catch (error) {
        return false;
      }
    }
    var x = Number(rectangle.x);
    var y = Number(rectangle.y);
    var width = Number(rectangle.width);
    var height = Number(rectangle.height);
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 ||
        x < 0 || y < 0 || x + width > PAGE_W || y + height > PAGE_H) return false;
    try {
      var context = pdf.context;
      var rect = lib.PDFArray.withContext(context);
      [x, y, x + width, y + height].forEach(function (value) {
        rect.push(lib.PDFNumber.of(value));
      });
      var action = lib.PDFDict.withContext(context);
      action.set(lib.PDFName.of('S'), lib.PDFName.of('URI'));
      action.set(lib.PDFName.of('URI'), lib.PDFString.of(uri));
      var annotation = lib.PDFDict.withContext(context);
      annotation.set(lib.PDFName.of('Type'), lib.PDFName.of('Annot'));
      annotation.set(lib.PDFName.of('Subtype'), lib.PDFName.of('Link'));
      annotation.set(lib.PDFName.of('Rect'), rect);
      annotation.set(lib.PDFName.of('Border'), lib.PDFArray.withContext(context));
      annotation.set(lib.PDFName.of('A'), action);
      var annotationRef = context.register(annotation);
      if (!annotationRef) return false;
      page.node.addAnnot(annotationRef);
      var annots = page.node.Annots();
      if (!annots || typeof annots.asArray !== 'function') return false;
      var present = annots.asArray().some(function (ref) {
        return ref === annotationRef || String(ref) === String(annotationRef);
      });
      if (!present) return false;
      return true;
    } catch (error) {
      return false;
    }
  }

  function normalizeStructuredPdfData(data) {
    var metadata = data && data.metadata && typeof data.metadata === 'object' ? data.metadata : {};
    var contentType = String(metadata.contentType || '').toLowerCase();
    if (contentType !== 'diary' && contentType !== 'memory') return data;
    var normalizedMessages = (Array.isArray(data.messages) ? data.messages : []).map(function (message) {
      var item = Object.assign({}, message || {});
      var content = typeof item.content === 'string' ? item.content : String(item.text || '');
      if (contentType === 'diary' && (item.isDayHeader || item.role === 'system' || /\u2500/.test(content))) {
        var heading = content.replace(/\u2500/g, '').replace(/^[\s-]+|[\s-]+$/g, '').trim();
        item.role = 'system';
        item.content = heading ? '# ' + heading : '';
      } else if (contentType === 'memory' && typeof item.category === 'string' && item.category.trim()) {
        var facts = Array.isArray(item.facts) ? item.facts : [];
        var body = facts.map(function (fact) { return '- ' + String(fact); }).join('\n');
        // Replika's scraper carries the same facts both structurally and in
        // content=facts.join('\n'). Structured facts are authoritative; the
        // legacy content field is only a fallback for envelopes without facts.
        item.content = '## ' + item.category.trim() + (body ? '\n' + body :
          (content.trim() ? '\n' + content : ''));
      }
      return item;
    });
    return Object.assign({}, data, { metadata: Object.assign({}, metadata), messages: normalizedMessages });
  }

  // Final archival renderer. It is the sole production render path. It
  // intentionally has three phases: preparation, measurement/pagination, and
  // drawing.  No page is created until media embedding and the immutable plan
  // are complete.
  async function generateConversationPdfFinal(data, options) {
    var lib = resolvePdfLib();
    if (!lib) throw new Error('PDF generation failed: the bundled pdf-lib library is not loaded.');
    var opts = options || {};
    if (!data || typeof data !== 'object') throw new Error('PDF generation failed: no conversation data.');
    var normalizedData = normalizeStructuredPdfData(data);
    var messages = Array.isArray(normalizedData.messages) ? normalizedData.messages : [];
    if (messages.length === 0) throw new Error('PDF generation failed: the conversation has no messages.');
    var sourceMetadata = normalizedData.metadata && typeof normalizedData.metadata === 'object' ? normalizedData.metadata : {};
    var effectivePlatform = opts.platform !== undefined ? opts.platform :
      (data.platform !== undefined ? data.platform : sourceMetadata.platform);
    var renderMetadata = Object.assign({}, sourceMetadata, { platform: effectivePlatform || 'unknown' });
    var renderData = Object.assign({}, normalizedData, { metadata: renderMetadata });
    var themeName = opts.exportTheme !== undefined ? opts.exportTheme : 'default';
    if (!ThemeRef || typeof ThemeRef.resolveExportTheme !== 'function') {
      throw new Error('PDF generation failed: the shared export-theme helper is not loaded.');
    }
    var theme = ThemeRef.resolveExportTheme(themeName, effectivePlatform);
    var pre = preflight(renderData, messages, true);
    if (!pre.ok) throw new Error(pre.problems[0]);

    // Preparation happens before PDFDocument.create.  In particular, every
    // source-order media occurrence is already numbered, filtered, and named
    // before any admitted image is allowed to influence layout.
    var includeImages = opts.includeImages === true;
    var media = preflightMedia(includeImages ? opts.fetchedImages : null);
    var diagnostics = [];
    var preparedMessages = messages.map(function (message, index) {
      var prepared = parseDetailedContent(String((message || {}).content || (message || {}).text || ''), index + 1);
      prepared.diagnostics.forEach(function (diagnostic) {
        if (diagnostics.indexOf(diagnostic) < 0) diagnostics.push(diagnostic);
      });
      return { message: message || {}, semantic: prepared };
    });
    var annotationEnabled = annotationCapability(lib);
    var generatedFooter = 'Generated by CinderACE - local direct PDF export' +
      (media.skips.length ? ' — ' + media.skips.length + ' media item(s) skipped (see note below)' : '');
    var receiptTexts = [generatedFooter];
    var captureCoverage = renderMetadata.coverage && typeof renderMetadata.coverage === 'object'
      ? renderMetadata.coverage : null;
    var capturePartial = Boolean(opts.capturePartial === true || (captureCoverage &&
      (captureCoverage.partial === true || captureCoverage.complete === false)) ||
      (Array.isArray(renderMetadata.warnings) && renderMetadata.warnings.length > 0));
    if (capturePartial) {
      receiptTexts.push('Capture status: PARTIAL - some conversation content may be missing or unresolved.');
      if (captureCoverage && Number.isFinite(captureCoverage.usable)) {
        receiptTexts.push('Usable messages: ' + captureCoverage.usable + ' of ' + messages.length + ' captured turns.');
      }
    }
    media.skips.forEach(function (skip) { receiptTexts.push('Skipped: ' + skip); });
    diagnostics.forEach(function (diagnostic) { receiptTexts.push(diagnostic); });
    if (!annotationEnabled) {
      receiptTexts.push('Annotations unavailable: PDF link annotations were not created.');
    }

    var sourceStrings = gatherTexts(renderData);
    var allStrings = sourceStrings.concat(receiptTexts);
    function collectSemanticStrings(blocks) {
      (blocks || []).forEach(function (block) {
        if (block.text) allStrings.push(String(block.text));
        (block.lines || []).forEach(function (line) {
          if (typeof line === 'string') allStrings.push(line);
          else if (line && line.text) allStrings.push(String(line.text));
        });
        (block.items || []).forEach(function (item) {
          if (item.text) allStrings.push(String(item.text));
        });
      });
    }
    preparedMessages.forEach(function (prepared) {
      collectSemanticStrings(prepared.semantic.blocks);
      var preparedRole = String(prepared.message.role || prepared.message.sender || 'unknown').toLowerCase();
      var preparedName = preparedRole === 'user' ? String((renderData.names && renderData.names.user) || 'User') :
        String((renderData.names && renderData.names.ai) || 'Assistant');
      allStrings.push(preparedName, preparedName + ' · continued');
    });
    media.images.forEach(function (image) {
      allStrings.push(mediaOccurrenceLabel(image, image.sourceIndex));
      if (image.caption) allStrings.push(image.caption);
      if (image.sourceUrl) allStrings.push(image.sourceUrl);
    });
    allStrings.push('CinderACE Archive', 'Page 1 of 1', ' · continued', 'Source:');
    var fontAssets = allStrings.some(function (value) { return findUnsupportedText(String(value)) !== null; })
      ? await loadFontAssets() : [];
    for (var stringIndex = 0; stringIndex < allStrings.length; stringIndex++) {
      var generatedString = String(allStrings[stringIndex]);
      if (generatedString.length > LIMITS.MAX_CHARS_PER_TEXT) {
        throw new Error('PDF generation failed: a generated field exceeds ' + LIMITS.MAX_CHARS_PER_TEXT +
          ' characters and cannot fit the PDF bounds.');
      }
      var unsupported = findUnsupportedText(generatedString, function (cp) {
        return fontSupportsCodePoint(cp, fontAssets);
      });
      if (unsupported) {
        throw new Error(stringIndex < sourceStrings.length
          ? 'This conversation contains characters the bundled PDF fonts cannot encode: ' + unsupported +
            '. The export was stopped so no glyphs are lost — export a different format, or remove those characters.'
          : 'PDF generation failed: generated media skip receipt/text contains ' + unsupported +
            ', which the bundled PDF fonts cannot encode. The export was stopped before PDF creation.');
      }
    }
    var neededUnicodeFonts = new Set();
    if (fontAssets.length) {
      allStrings.forEach(function (value) {
        if (findUnsupportedText(String(value)) === null) return;
        graphemes(value).forEach(function (cluster) {
          var id = chooseFontId(cluster, fontAssets);
          if (id && id !== 'standard') { neededUnicodeFonts.add(id); return; }
          if (!id) Array.from(cluster).forEach(function (character) {
            var characterId = chooseFontId(character, fontAssets);
            if (characterId && characterId !== 'standard') neededUnicodeFonts.add(characterId);
          });
        });
      });
    }

    var PDFDocument = lib.PDFDocument;
    var StandardFonts = lib.StandardFonts;
    var rgb = lib.rgb;
    var pdf = await PDFDocument.create();
    pdf.setTitle(String(renderMetadata.title || 'Conversation'));
    pdf.setProducer('CinderACE (pdf-lib)');
    pdf.setCreator('CinderACE direct PDF export');
    if (opts.fixedDate) {
      var fixedDate = new Date(opts.fixedDate);
      if (!Number.isNaN(fixedDate.getTime())) {
        if (typeof pdf.setCreationDate === 'function') pdf.setCreationDate(fixedDate);
        if (typeof pdf.setModificationDate === 'function') pdf.setModificationDate(fixedDate);
      }
    }
    // Font embedding is still before all pages/operators. The same font
    // selection measures and draws each Unicode run.
    var embeddedUnicode = {};
    if (fontAssets.length) {
      pdf.registerFontkit(resolveFontkit());
      for (var fontIndex = 0; fontIndex < fontAssets.length; fontIndex++) {
        var asset = fontAssets[fontIndex];
        if (!neededUnicodeFonts.has(asset.id)) continue;
        // fontkit 1.1.1 produces missing subset outlines for some Noto Emoji
        // and Noto Sans Mono glyphs (including box drawing); full fonts render.
        embeddedUnicode[asset.id] = await pdf.embedFont(asset.bytes,
          { subset: asset.id !== 'emoji' && asset.id !== 'mono' });
      }
    }
    var helv = fontFacade(await pdf.embedFont(StandardFonts.Helvetica), fontAssets, embeddedUnicode);
    var helvBold = fontFacade(await pdf.embedFont(StandardFonts.HelveticaBold), fontAssets, embeddedUnicode);
    var helvOblique = fontFacade(await pdf.embedFont(StandardFonts.HelveticaOblique), fontAssets, embeddedUnicode);
    var courier = fontFacade(await pdf.embedFont(StandardFonts.Courier), fontAssets, embeddedUnicode);

    function color(hex) {
      return rgb(parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255,
        parseInt(hex.slice(5, 7), 16) / 255);
    }
    var pageColor = color(theme.page);
    var headerColor = color(theme.header);
    var inkColor = color(theme.ink);
    var mutedColor = color(hexContrast(theme.muted, theme.surface) >= 4.5 ? theme.muted : theme.ink);
    var footerColor = color(hexContrast(theme.footer || theme.muted, theme.page) >= 4.5 ? (theme.footer || theme.muted) : theme.ink);
    var accentColor = color(theme.accent);
    var userSurfaceColor = color(theme.userSurface);
    var assistantSurfaceColor = color(theme.assistantSurface);
    var userNameColor = color(hexContrast(theme.userName, theme.userSurface) >= 4.5 ? theme.userName : theme.ink);
    var assistantNameColor = color(hexContrast(theme.assistantName, theme.assistantSurface) >= 4.5 ? theme.assistantName : theme.ink);
    var codePanelColor = color(theme.codePanel);
    var codeTextColor = color(theme.codeText);
    var codeBorderColor = color(theme.codeBorder);
    var thinkingSurfaceColor = color(theme.thinkingSurface);
    var thinkingTextColor = color(theme.thinkingText);
    var researchSurfaceColor = color(theme.researchSurface);
    var researchTextColor = color(theme.researchText);
    var attachmentSurfaceColor = color(theme.attachmentSurface);
    var attachmentTextColor = color(theme.attachmentText);
    var cardMutedColor = color(hexContrast(theme.muted, theme.attachmentSurface) >= 4.5 ? theme.muted : theme.ink);
    var quoteSurfaceColor = color(theme.researchSurface);
    var quoteTextColor = color(hexContrast(theme.researchText, theme.researchSurface) >= 4.5 ? theme.researchText : theme.ink);

    var FOOTER_BOTTOM = 64;
    var PAGE_TOP = PAGE_H - MARGIN;
    var INNER_W = CONTENT_W - 16;
    var BODY_LEAD = 15;
    var TABLE_SIZE = 8.5;
    var TABLE_LEAD = 12;
    var TABLE_CELL_PAD = 4;
    var CODE_SIZE = 9.5;
    var CODE_LEAD = 13;
    var CARD_GAP = 10;
    var CARD_PAD = 10;

    var receiptLines = [];
    receiptTexts.forEach(function (receipt) {
      wrapLine(helv, receipt, 8.5, CONTENT_W).forEach(function (line) { receiptLines.push(line); });
    });
    var receiptInline = receiptLines.length * 11 + 16 <= MAX_INLINE_RECEIPT_HEIGHT;
    var contentBottom = FOOTER_BOTTOM + (receiptInline ? receiptLines.length * 11 + 16 : 0);

    // Embed every admitted image before page creation.  A failed embed aborts
    // with no page operators emitted.
    var admittedByOccurrence = {};
    var admittedBySourceIndex = {};
    for (var mediaIndex = 0; mediaIndex < media.images.length; mediaIndex++) {
      var mediaEntry = media.images[mediaIndex];
      try {
        mediaEntry.embedded = mediaEntry.type === 'image/jpeg'
          ? await pdf.embedJpg(mediaEntry.bytes) : await pdf.embedPng(mediaEntry.bytes);
      } catch (embedError) {
        throw new Error('PDF image ' + mediaOccurrenceLabel(mediaEntry, mediaIndex) +
          ' could not be embedded; export aborted: ' +
          String(embedError && embedError.message ? embedError.message : embedError).substring(0, 120));
      }
      if (mediaEntry.occurrenceId) {
        admittedByOccurrence[mediaEntry.occurrenceId] = mediaEntry;
      } else if (Number.isFinite(Number(mediaEntry.sourceIndex))) {
        // Legacy callers may provide valid fetched entries without an
        // occurrenceId. preflightMedia preserves their deterministic source
        // index; associate that entry with the matching source event while
        // keeping explicit occurrenceId mapping authoritative above.
        admittedBySourceIndex[Number(mediaEntry.sourceIndex)] = mediaEntry;
      }
    }
    var suppliedRecords = Array.isArray(opts.mediaRecords) ? opts.mediaRecords :
      (Array.isArray(renderData.mediaRecords) ? renderData.mediaRecords : null);
    var fetchedRecords = Array.isArray(opts.fetchedImages) ? opts.fetchedImages : [];
    var fetchedByOccurrence = {};
    fetchedRecords.forEach(function (image, index) {
      var record = image && image.record && typeof image.record === 'object' ? image.record : image;
      if (record && record.occurrenceId) fetchedByOccurrence[record.occurrenceId] = image;
      else if (record) fetchedByOccurrence['__index:' + index] = image;
    });
    var sourceRecords = suppliedRecords && suppliedRecords.length ? suppliedRecords :
      fetchedRecords.map(function (image) {
        return image && image.record && typeof image.record === 'object' ? image.record : image;
      });
    var sourceEvents = (sourceRecords || []).map(function (record, index) {
      var occurrenceId = record && record.occurrenceId;
      var fetched = occurrenceId ? fetchedByOccurrence[occurrenceId] : fetchedByOccurrence['__index:' + index];
      var ordinal = Number(record && (record.ordinal || record.occurrenceOrdinal));
      if (!Number.isFinite(ordinal) || ordinal < 1) ordinal = index + 1;
      var entry = occurrenceId
        ? admittedByOccurrence[occurrenceId]
        : admittedBySourceIndex[index];
      return { record: record || {}, fetched: fetched || null, entry: entry || null,
        ordinal: ordinal, sourceIndex: index };
    });
    Object.keys(admittedByOccurrence).forEach(function (occurrenceId) {
      if (!sourceEvents.some(function (event) { return event.record.occurrenceId === occurrenceId; })) {
        var entry = admittedByOccurrence[occurrenceId];
        sourceEvents.push({ record: entry, fetched: entry, entry: entry, ordinal: Number(entry.ordinal) || sourceEvents.length + 1,
          sourceIndex: sourceEvents.length });
      }
    });
    sourceEvents.sort(function (a, b) { return a.ordinal - b.ordinal || a.sourceIndex - b.sourceIndex; });

    function linkColorFor(surfaceHex, isUser) {
      return color(chooseLinkColor(theme, surfaceHex, isUser));
    }
    function fontForRun(run, override) { return run.type === 'code' ? courier : (override || helv); }
    function sizeForRun(run, fallback) { return run.type === 'code' ? CODE_SIZE : fallback; }
    function runWidth(run, fallback, override) {
      var font = fontForRun(run, override);
      var size = sizeForRun(run, fallback);
      return font.widthOfTextAtSize(run.text, size) + (run.type === 'code' ? 4 : 0);
    }
    function wrapRuns(runs, width, fallbackSize, overrideFont) {
      var lines = [[]];
      var lineWidth = 0;
      (runs || []).forEach(function (run) {
        var source = String(run.text || '').replace(/\t/g, '    ');
        for (var character of graphemes(source)) {
          if (character === '\n') { lines.push([]); lineWidth = 0; continue; }
          var piece = { type: run.type, text: character, uri: run.uri, bare: run.bare };
          var widthPart = runWidth(piece, fallbackSize, overrideFont);
          if (lines[lines.length - 1].length > 0 && lineWidth + widthPart > width) {
            var activeLine = lines[lines.length - 1];
            var breakAfter = -1;
            for (var pieceIndex = activeLine.length - 1; pieceIndex >= 0; pieceIndex--) {
              if (/^\s+$/u.test(activeLine[pieceIndex].text)) { breakAfter = pieceIndex + 1; break; }
            }
            if (breakAfter > 0) {
              var nextLine = activeLine.splice(breakAfter);
              lines.push(nextLine);
              lineWidth = nextLine.reduce(function (sum, item) { return sum + runWidth(item, fallbackSize, overrideFont); }, 0);
              if (lineWidth + widthPart > width && nextLine.length > 0) {
                lines.push([]); lineWidth = 0;
              }
            } else {
              lines.push([]); lineWidth = 0;
            }
          }
          lines[lines.length - 1].push(piece);
          lineWidth += widthPart;
        }
      });
      return lines.map(function (line) {
        var merged = [];
        line.forEach(function (piece) {
          var last = merged[merged.length - 1];
          if (last && last.type === piece.type && last.uri === piece.uri) last.text += piece.text;
          else merged.push({ type: piece.type, text: piece.text, uri: piece.uri, bare: piece.bare });
        });
        merged.forEach(function (piece) { piece.width = runWidth(piece, fallbackSize, overrideFont); });
        return { segments: merged, width: merged.reduce(function (sum, piece) { return sum + piece.width; }, 0) };
      });
    }
    function rawCodeLines(lines, width) {
      var output = [];
      (lines || []).forEach(function (line) {
        wrapLine(courier, line, CODE_SIZE, width).forEach(function (wrapped) {
          output.push({ segments: [{ type: 'rawcode', text: wrapped,
            width: courier.widthOfTextAtSize(wrapped, CODE_SIZE) }], width: courier.widthOfTextAtSize(wrapped, CODE_SIZE) });
        });
      });
      return output;
    }
    function plainLines(text, size, width) {
      return wrapLine(helv, String(text || ''), size, width).map(function (line) {
        return { segments: [{ type: 'text', text: line, width: helv.widthOfTextAtSize(line, size) }], width: helv.widthOfTextAtSize(line, size) };
      });
    }
    function blockLineHeight(block) {
      return block.kind === 'heading' ? block.lead : BODY_LEAD;
    }
    function makeSemanticItem(block, isUser) {
      if (block.type === 'paragraph' && String(block.text || '').trim() !== '') return {
        kind: 'paragraph', lines: wrapRuns(block.runs, INNER_W - 16, 11), offset: 0,
        lead: BODY_LEAD, textColor: inkColor, linkColor: linkColorFor(isUser ? theme.userSurface : theme.assistantSurface, isUser)
      };
      if (block.type === 'heading') {
        var headingSize = block.level === 1 ? 18 : (block.level === 2 ? 15 : (block.level === 3 ? 12.5 : 11.5));
        return { kind: 'heading', level: block.level, lines: wrapRuns(block.runs, INNER_W - 16, headingSize, helvBold),
          offset: 0, lead: lineLeading(headingSize), size: headingSize, textColor: inkColor,
          linkColor: linkColorFor(isUser ? theme.userSurface : theme.assistantSurface, isUser) };
      }
      if (block.type === 'table' && block.rows.length > 1) {
        var tableWidth = INNER_W - 8;
        var columnCount = block.alignments.length;
        var minimumWeight = Math.min(tableWidth / columnCount, 38);
        var weights = Array(columnCount).fill(minimumWeight);
        block.rows.forEach(function (row) {
          row.cells.forEach(function (cell, columnIndex) {
            var longestWord = 0;
            (cell.runs || []).forEach(function (run) {
              var font = fontForRun(run, row.header ? helvBold : undefined);
              var size = sizeForRun(run, TABLE_SIZE);
              String(run.text || '').split(/\s+/).forEach(function (word) {
                var codeSpacing = run.type === 'code' ? graphemes(word).length * 4 : 0;
                longestWord = Math.max(longestWord, font.widthOfTextAtSize(word, size) + codeSpacing);
              });
            });
            weights[columnIndex] = Math.max(weights[columnIndex], Math.min(longestWord + TABLE_CELL_PAD * 2,
              tableWidth / columnCount * 1.8));
          });
        });
        var weightTotal = weights.reduce(function (sum, weight) { return sum + weight; }, 0);
        var columnWidths = weights.map(function (weight) { return tableWidth * weight / weightTotal; });
        function measuredTableRow(sourceRow) {
          var cells = sourceRow.cells.map(function (cell, columnIndex) {
            var textWidth = Math.max(1, columnWidths[columnIndex] - TABLE_CELL_PAD * 2);
            return { lines: wrapRuns(cell.runs, textWidth, TABLE_SIZE, sourceRow.header ? helvBold : undefined), alignment: block.alignments[columnIndex],
              linkColor: linkColorFor(sourceRow.header ? theme.userSurface : theme.assistantSurface, isUser) };
          });
          var lineCount = cells.reduce(function (count, cell) { return Math.max(count, cell.lines.length); }, 1);
          return { cells: cells, lineCount: lineCount, height: lineCount * TABLE_LEAD + TABLE_CELL_PAD * 2,
            header: sourceRow.header === true };
        }
        var rows = block.rows.map(measuredTableRow);
        return { kind: 'table', headerRow: rows[0], rows: rows.slice(1), columnWidths: columnWidths,
          width: tableWidth, offset: 0, lineOffset: 0, alignments: block.alignments };
      }
      if (block.type === 'rule') return { kind: 'rule', rendered: false };
      if (block.type === 'list') {
        var listItems = block.items.map(function (item) {
          var indent = Math.max(0, Math.min(8, Number(item.indent) || 0));
          return { marker: item.marker, ordered: block.ordered, indent: indent,
            lines: wrapRuns(item.runs, Math.max(1, INNER_W - 32 - indent * 12), 11), offset: 0 };
        });
        return { kind: 'list', items: listItems, offset: 0, textColor: inkColor,
          linkColor: linkColorFor(isUser ? theme.userSurface : theme.assistantSurface, isUser) };
      }
      if (block.type === 'quote') return {
        kind: 'quote', lines: block.lines.reduce(function (all, line) {
          return all.concat(wrapRuns(line.runs, INNER_W - 32, 11, helvOblique));
        }, []), offset: 0, textColor: quoteTextColor,
        linkColor: linkColorFor(theme.researchSurface, isUser)
      };
      if (block.type === 'code') return {
        kind: 'code', label: block.language || 'Code', lines: rawCodeLines(block.lines, INNER_W - 20),
        offset: 0
      };
      return null;
    }
    function makeBoxItem(kind, heading, text, fill, textColor, isUser) {
      return { kind: kind, heading: heading, lines: plainLines(text, 11, INNER_W - 16), offset: 0,
        fill: fill, textColor: textColor, linkColor: linkColorFor(isUser ? theme.userSurface : theme.assistantSurface, isUser) };
    }
    function speakerName(message) {
      var role = String(message.role || message.sender || 'unknown').toLowerCase();
      if (role === 'system') {
        return String((renderData.metadata && renderData.metadata.contentType === 'memory') ? 'Memory' : 'Diary');
      }
      return role === 'user' ? String((renderData.names && renderData.names.user) || 'User') :
        String((renderData.names && renderData.names.ai) || 'Assistant');
    }
    function speakerOverhead(name) {
      return 10 + wrapLine(helvBold, name, 10, INNER_W).length * 12 + 5 + 8;
    }
    function cardTextLines(entry, width) {
      var available = width - CARD_PAD * 2;
      var label = mediaOccurrenceLabel(entry, entry.sourceIndex);
      var captionLines = entry.caption ? wrapRuns([semanticTextRun('text', entry.caption)], available, 9) : [];
      var sourceLines = entry.sourceUrl ? wrapRuns([semanticTextRun('text', 'Source: '),
        semanticTextRun('link', entry.sourceUrl, { uri: entry.sourceUrl, bare: true })], available, 8.5) : [];
      return { label: plainLines(label, 9, available), caption: captionLines, source: sourceLines };
    }
    function makeCard(entry, width, maxHeight) {
      var textLines = cardTextLines(entry, width);
      var textHeight = textLines.label.length * 11 + (textLines.caption.length ? 3 + textLines.caption.length * 10 : 0) +
        (textLines.source.length ? 3 + textLines.source.length * 10 : 0);
      var fixed = CARD_PAD * 2 + textHeight;
      var imageWidth = width - CARD_PAD * 2;
      var imageHeightLimit = Number.isFinite(maxHeight) ? maxHeight - fixed : Infinity;
      if (imageWidth <= 0 || imageHeightLimit <= 0) {
        throw new Error('PDF image ' + mediaOccurrenceLabel(entry, entry.sourceIndex) +
          ' caption/source leaves no positive image area on a fresh page.');
      }
      var scale = Math.min(1, imageWidth / entry.width, imageHeightLimit / entry.height);
      var renderedWidth = Math.max(1, entry.width * scale);
      var renderedHeight = Math.max(1, entry.height * scale);
      if (renderedWidth <= 0 || renderedHeight <= 0) {
        throw new Error('PDF image ' + mediaOccurrenceLabel(entry, entry.sourceIndex) +
          ' cannot be assigned a positive bitmap area.');
      }
      return { entry: entry, width: width, height: fixed + renderedHeight, imageWidth: renderedWidth,
        imageHeight: renderedHeight, textLines: textLines, sourceUri: entry.sourceUrl || '', x: 0, top: 0 };
    }
    function makeImageRows(entries, freshCapacity) {
      var rows = [];
      var normal = function (entry) { var ratio = entry.width / entry.height; return ratio >= 0.6 && ratio <= 1.8; };
      var cellWidth = (INNER_W - CARD_GAP) / 2;
      var canPair = cellWidth >= 120;
      for (var index = 0; index < entries.length; index++) {
        var first = entries[index];
        var second = entries[index + 1];
        if (second && canPair && normal(first) && normal(second)) {
          var firstCard = makeCard(first, cellWidth, Infinity);
          var secondCard = makeCard(second, cellWidth, Infinity);
          var pairHeight = Math.max(firstCard.height, secondCard.height);
          if (pairHeight <= freshCapacity) {
            rows.push({ kind: 'imageRow', cards: [firstCard, secondCard], height: pairHeight, paired: true });
            index++;
            continue;
          }
        }
        var singleCard = makeCard(first, INNER_W, freshCapacity);
        rows.push({ kind: 'imageRow', cards: [singleCard], height: singleCard.height, paired: false });
      }
      return rows;
    }
    function makeMessageItems(prepared, index, messageMedia) {
      var message = prepared.message;
      var isUser = String(message.role || message.sender || 'unknown').toLowerCase() === 'user';
      var items = [];
      if (message.thinking) items.push(makeBoxItem('thinking', 'Thinking', message.thinking,
        thinkingSurfaceColor, thinkingTextColor, isUser));
      if (message.research) items.push(makeBoxItem('research', 'Research', message.research,
        researchSurfaceColor, researchTextColor, isUser));
      if (Array.isArray(message.attachments)) message.attachments.forEach(function (attachment) {
        var item = attachment || {};
        var sizeLabel = item.size ? ' (' + (item.size / 1024).toFixed(1) + 'KB)' : '';
        items.push(makeBoxItem('attachment', 'Attachment: ' + String(item.name || item.type || 'file') + sizeLabel,
          item.extractedContent || '', attachmentSurfaceColor, attachmentTextColor, isUser));
      });
      prepared.semantic.blocks.forEach(function (block) {
        var item = makeSemanticItem(block, isUser);
        if (item) items.push(item);
      });
      messageMedia = Array.isArray(messageMedia) ? messageMedia : [];
      var fresh = PAGE_TOP - contentBottom - speakerOverhead(speakerName(message));
      makeImageRows(messageMedia, fresh).forEach(function (row) { items.push(row); });
      return items;
    }
    function remaining(item) {
      if (item.kind === 'rule' || item.kind === 'imageRow') return !item.rendered;
      if (item.kind === 'table') return item.offset < item.rows.length;
      if (item.kind === 'list') return item.offset < item.items.length;
      if (item.kind === 'quote') return item.offset < item.lines.length;
      return item.offset < item.lines.length;
    }
    function wholeHeight(item, firstChunk) {
      if (item.kind === 'rule') return 12;
      if (item.kind === 'imageRow') return item.height;
      if (item.kind === 'table') return item.headerRow.height + item.rows.reduce(function (sum, row) {
        return sum + row.height;
      }, 0);
      if (item.kind === 'list') return item.items.reduce(function (sum, listItem) {
        return sum + listItem.lines.length * BODY_LEAD + 2;
      }, 0) + 2;
      if (item.kind === 'quote') return 20 + item.lines.length * BODY_LEAD;
      var labelLines = item.heading ? wrapLine(helvBold, item.heading, 9, INNER_W - 16).length : 0;
      var fixed = item.kind === 'code' ? 16 + (firstChunk ? 0 : 0) + wrapLine(helvBold,
        firstChunk ? item.label : item.label + ' · continued', 9, INNER_W - 20).length * 11 :
        (item.heading ? 16 + labelLines * 11 : 0);
      return fixed + item.lines.length * (item.lead || (item.kind === 'code' ? CODE_LEAD : BODY_LEAD));
    }
    function chunkFor(item, available, firstChunk) {
      if (item.kind === 'rule' || item.kind === 'imageRow') {
        var atomicHeight = item.kind === 'rule' ? 12 : item.height;
        if (atomicHeight > available) return null;
        return { height: atomicHeight, item: item };
      }
      if (item.kind === 'table') {
        var header = item.headerRow;
        var used = header.height;
        var body = [];
        var rowIndex = item.offset;
        var lineOffset = item.lineOffset;
        function cloneTableLine(line) {
          return { width: line.width, segments: line.segments.map(function (segment) { return Object.assign({}, segment); }) };
        }
        function tableRowSlice(row, startLine, lineCount, height) {
          return { header: row.header, height: height, lineCount: lineCount,
            cells: row.cells.map(function (cell) {
              return { alignment: cell.alignment, linkColor: cell.linkColor,
                lines: cell.lines.slice(startLine, startLine + lineCount).map(cloneTableLine) };
            }) };
        }
        if (used + TABLE_LEAD + TABLE_CELL_PAD * 2 > available) return null;
        while (rowIndex < item.rows.length) {
          var row = item.rows[rowIndex];
          var remainingLines = row.lineCount - lineOffset;
          var rowHeight = remainingLines * TABLE_LEAD + TABLE_CELL_PAD * 2;
          if (rowHeight <= available - used) {
            body.push(tableRowSlice(row, lineOffset, remainingLines, rowHeight));
            used += rowHeight;
            rowIndex++;
            lineOffset = 0;
            continue;
          }
          var lineCapacity = Math.floor((available - used - TABLE_CELL_PAD * 2) / TABLE_LEAD);
          if (lineCapacity < 1) break;
          var sliceCount = Math.min(remainingLines, lineCapacity);
          var sliceHeight = sliceCount * TABLE_LEAD + TABLE_CELL_PAD * 2;
          body.push(tableRowSlice(row, lineOffset, sliceCount, sliceHeight));
          used += sliceHeight;
          lineOffset += sliceCount;
          if (lineOffset >= row.lineCount) { rowIndex++; lineOffset = 0; }
          break;
        }
        if (!body.length) return null;
        return { height: used, tableRows: [tableRowSlice(header, 0, header.lineCount, header.height)].concat(body),
          nextOffset: rowIndex, nextLineOffset: lineOffset };
      }
      if (item.kind === 'list') {
        var used = 2;
        var listIndex = item.offset;
        var lineOffset = item.lineOffset || 0;
        var listItems = [];
        while (listIndex < item.items.length) {
          var listItem = item.items[listIndex];
          var remainingLines = listItem.lines.length - lineOffset;
          var listHeight = remainingLines * BODY_LEAD + 2;
          if (used + listHeight <= available) {
            listItems.push(Object.assign({}, listItem, { lines: listItem.lines.slice(lineOffset), startsAtFirst: lineOffset === 0 }));
            used += listHeight;
            listIndex++;
            lineOffset = 0;
            continue;
          }
          var lineCapacity = Math.floor((available - used - 2) / BODY_LEAD);
          if (lineCapacity < 1) break;
          var sliceCount = Math.min(remainingLines, lineCapacity);
          listItems.push(Object.assign({}, listItem, {
            lines: listItem.lines.slice(lineOffset, lineOffset + sliceCount), startsAtFirst: lineOffset === 0
          }));
          used += sliceCount * BODY_LEAD + 2;
          lineOffset += sliceCount;
          if (lineOffset >= listItem.lines.length) { listIndex++; lineOffset = 0; }
          break;
        }
        if (!listItems.length) return null;
        return { height: used, nextOffset: listIndex, nextLineOffset: lineOffset, listItems: listItems };
      }
      if (item.kind === 'quote') {
        var quoteFixed = 20;
        var quoteCount = Math.min(item.lines.length - item.offset, Math.floor((available - quoteFixed) / BODY_LEAD));
        if (quoteCount < 1) return null;
        return { height: quoteFixed + quoteCount * BODY_LEAD, count: quoteCount,
          quoteLines: item.lines.slice(item.offset, item.offset + quoteCount) };
      }
      var label = item.kind === 'code' ? (firstChunk ? item.label : item.label + ' · continued') : item.heading;
      var labelLines = label ? wrapLine(helvBold, label, 9, INNER_W - (item.kind === 'code' ? 20 : 16)) : [];
      var fixed = item.kind === 'code' ? 16 + labelLines.length * 11 : (label ? 16 + labelLines.length * 11 : 0);
      var lead = item.lead || (item.kind === 'code' ? CODE_LEAD : BODY_LEAD);
      var countLines = Math.min(item.lines.length - item.offset, Math.floor((available - fixed) / lead));
      if (countLines < 1) return null;
      return { height: fixed + countLines * lead, count: countLines,
        lines: item.lines.slice(item.offset, item.offset + countLines), labelLines: labelLines };
    }
    function placeLine(line, x, top, size, pagePlan, linkColor) {
      var cursor = x;
      line.segments.forEach(function (segment) {
        segment.x = cursor;
        segment.top = top;
        segment.size = segment.type === 'code' ? CODE_SIZE : size;
        segment.linkColor = linkColor;
        if (segment.type === 'link' && annotationEnabled && isStrictUri(segment.uri)) {
          pagePlan.links.push({ x: cursor, y: top - segment.size - 1, width: segment.width,
            height: segment.size + 2, uri: segment.uri });
        }
        cursor += segment.width;
      });
    }
    function placeChunk(chunk, item, top, pagePlan) {
      chunk.planTop = top;
      if (item.kind === 'table') {
        chunk.cellPlans = [];
        var rowTop = top;
        chunk.tableRows.forEach(function (row) {
          var rowPlan = { header: row.header, height: row.height, cells: [],
            fill: row.header ? userSurfaceColor : assistantSurfaceColor };
          var cellX = MARGIN + 4;
          row.cells.forEach(function (cell, cellIndex) {
            var cellWidth = item.columnWidths[cellIndex];
            var cellPlan = { x: cellX, y: rowTop - row.height + 2, width: cellWidth,
              height: row.height, lines: [] };
            cell.lines.forEach(function (line, lineIndex) {
              if (row.header) line.segments.forEach(function (segment) { segment.bold = true; });
              var inset = TABLE_CELL_PAD;
              var lineX = cellX + inset;
              var innerWidth = Math.max(0, cellWidth - inset * 2);
              if (cell.alignment === 'right') lineX += innerWidth - line.width;
              else if (cell.alignment === 'center') lineX += (innerWidth - line.width) / 2;
              placeLine(line, lineX, rowTop - TABLE_CELL_PAD - lineIndex * TABLE_LEAD, TABLE_SIZE,
                pagePlan, cell.linkColor);
              cellPlan.lines.push(line);
            });
            rowPlan.cells.push(cellPlan);
            cellX += cellWidth;
          });
          chunk.cellPlans.push(rowPlan);
          rowTop -= row.height;
        });
      } else if (item.kind === 'paragraph' || item.kind === 'heading') {
        var size = item.size || 11;
        chunk.lines.forEach(function (line, index) {
          if (item.kind === 'heading') line.segments.forEach(function (segment) { segment.bold = true; });
          placeLine(line, MARGIN + 8, top - index * item.lead, size, pagePlan, item.linkColor);
        });
      } else if (item.kind === 'code') {
        chunk.panel = { x: MARGIN, y: top - chunk.height + 2, width: INNER_W, height: chunk.height };
        chunk.labelPlans = [];
        chunk.labelLines.forEach(function (line, index) {
          var labelLine = { segments: [{ type: 'text', text: line, width: helvBold.widthOfTextAtSize(line, 9), bold: true }] };
          labelLine.width = labelLine.segments[0].width;
          placeLine(labelLine, MARGIN + 10, top - 8 - index * 11, 9, pagePlan, null);
          labelLine.rect = { x: MARGIN + 10, y: top - 8 - index * 11 - 10, width: labelLine.width, height: 11 };
          chunk.labelPlans.push(labelLine);
        });
        var codeTop = top - 8 - chunk.labelLines.length * 11;
        chunk.codeLinePlans = [];
        var previousCodeTop = Infinity;
        chunk.lines.forEach(function (line, index) {
          var lineTop = codeTop - index * CODE_LEAD;
          if (!Number.isFinite(lineTop) || (index > 0 && previousCodeTop - lineTop !== CODE_LEAD)) {
            throw new Error('PDF code layout produced non-monotonic line baselines.');
          }
          placeLine(line, MARGIN + 10, lineTop, CODE_SIZE, pagePlan, null);
          line.rect = { x: MARGIN + 10, y: lineTop - CODE_SIZE - 1, width: line.width, height: CODE_SIZE + 2 };
          if (line.rect.y < chunk.panel.y || line.rect.y + line.rect.height > chunk.panel.y + chunk.panel.height) {
            throw new Error('PDF code layout placed a line outside its code panel.');
          }
          chunk.codeLinePlans.push(line);
          previousCodeTop = lineTop;
        });
      } else if (item.kind === 'list') {
        var listTop = top;
        chunk.markerLines = [];
        chunk.listItems.forEach(function (listItem) {
          var marker = listItem.ordered ? String(listItem.marker) + '.' : '•';
          listItem.lines.forEach(function (line, lineIndex) {
            if (lineIndex === 0 && listItem.startsAtFirst) {
              var markerLine = { segments: [{ type: 'text', text: marker,
                width: helv.widthOfTextAtSize(marker, 11) }] };
              chunk.markerLines.push(markerLine);
              placeLine(markerLine, MARGIN + 8 + listItem.indent * 14, listTop, 11, pagePlan, item.linkColor);
            }
            placeLine(line, MARGIN + 26 + listItem.indent * 14, listTop, 11, pagePlan, item.linkColor);
            listTop -= BODY_LEAD;
          });
          listTop -= 2;
        });
      } else if (item.kind === 'quote') {
        chunk.panel = { x: MARGIN + 4, y: top - chunk.height + 2, width: INNER_W - 8, height: chunk.height };
        chunk.rail = { x: MARGIN + 4, y: top - chunk.height + 2, width: 3, height: chunk.height };
        var quoteTop = top - 10;
        chunk.quoteLines.forEach(function (line) {
          line.segments.forEach(function (segment) { segment.quote = true; });
          placeLine(line, MARGIN + 22, quoteTop, 11, pagePlan, item.linkColor);
          quoteTop -= BODY_LEAD;
        });
      } else if (item.kind === 'rule') {
        chunk.rule = { x: MARGIN + 4, y: top - 6, width: INNER_W - 8 };
      } else if (item.kind === 'imageRow') {
        var cardX = MARGIN + 4;
        chunk.cards = item.cards;
        item.cards.forEach(function (card) {
          card.x = cardX;
          card.top = top;
          card.rect = { x: card.x, y: card.top - card.height + 2, width: card.width, height: card.height };
          card.textPlan = { label: [], caption: [], source: [], image: null };
          function placeCardLines(lines, section, size, startTop) {
            lines.forEach(function (line, lineIndex) {
              if (section === 'label') line.segments.forEach(function (segment) { segment.bold = true; });
              var lineTop = startTop - lineIndex * 10;
              if (section === 'label') lineTop = startTop - lineIndex * 11;
              placeLine(line, card.x + CARD_PAD, lineTop, size, pagePlan, null);
              line.rect = { x: card.x + CARD_PAD, y: lineTop - size - 1, width: line.width, height: size + 2 };
              if (!Number.isFinite(line.rect.x) || !Number.isFinite(line.rect.y) ||
                  line.rect.x < card.rect.x + CARD_PAD ||
                  line.rect.x + line.rect.width > card.rect.x + card.rect.width - CARD_PAD ||
                  line.rect.y < card.rect.y + 2 ||
                  line.rect.y + line.rect.height > card.rect.y + card.rect.height - CARD_PAD) {
                throw new Error('PDF image ' + mediaOccurrenceLabel(card.entry, card.entry.sourceIndex) +
                  ' text plan exceeds its card bounds.');
              }
              card.textPlan[section].push(line);
            });
          }
          var labelTop = card.top - CARD_PAD;
          placeCardLines(card.textLines.label, 'label', 9, labelTop);
          var captionTop = labelTop - card.textLines.label.length * 11 - 3;
          placeCardLines(card.textLines.caption, 'caption', 9, captionTop);
          var sourceTop = card.textLines.caption.length
            ? captionTop - card.textLines.caption.length * 10 - 3
            : labelTop - card.textLines.label.length * 11 - 3;
          placeCardLines(card.textLines.source, 'source', 8.5, sourceTop);
          card.imageRect = { x: card.x + (card.width - card.imageWidth) / 2,
            y: card.top - card.height + CARD_PAD, width: card.imageWidth, height: card.imageHeight };
          var imageTop = card.imageRect.y + card.imageRect.height;
          var cardTextPlan = card.textPlan.source.concat(card.textPlan.caption, card.textPlan.label);
          var lowestTextY = cardTextPlan.reduce(function (bottom, line) { return Math.min(bottom, line.rect.y); }, Infinity);
          if (!Number.isFinite(lowestTextY) || lowestTextY < imageTop || imageTop < card.rect.y + 2 ||
              card.imageRect.y < card.rect.y + 2 ||
              card.imageRect.x < card.rect.x + CARD_PAD ||
              card.imageRect.x + card.imageRect.width > card.rect.x + card.rect.width - CARD_PAD ||
              card.imageRect.y + card.imageRect.height > card.rect.y + card.rect.height - 2) {
            throw new Error('PDF image ' + mediaOccurrenceLabel(card.entry, card.entry.sourceIndex) +
              ' image/text plan overlaps or exceeds its card bounds.');
          }
          cardX += card.width + CARD_GAP;
        });
      } else {
        var boxY = top - 8;
        chunk.panel = { x: MARGIN + 4, y: top - chunk.height + 2, width: INNER_W - 8, height: chunk.height };
        if (!Number.isFinite(chunk.panel.x) || !Number.isFinite(chunk.panel.y) ||
            chunk.panel.x < MARGIN || chunk.panel.x + chunk.panel.width > PAGE_W - MARGIN ||
            chunk.panel.y < contentBottom || chunk.panel.y + chunk.panel.height > PAGE_TOP) {
          throw new Error('PDF ' + item.kind + ' panel plan exceeds the content/footer bounds.');
        }
        var boxLineRect = function (line, size) {
          var firstSegment = line.segments[0];
          var rect = { x: firstSegment.x, y: firstSegment.top - size,
            width: line.width, height: size + 1 };
          if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y) ||
              rect.x < chunk.panel.x || rect.x + rect.width > chunk.panel.x + chunk.panel.width ||
              rect.y < chunk.panel.y || rect.y + rect.height > chunk.panel.y + chunk.panel.height) {
            throw new Error('PDF ' + item.kind + ' text plan exceeds its panel bounds.');
          }
          line.rect = rect;
          return line;
        };
        chunk.labelPlans = [];
        if (item.heading) {
          chunk.labelLines.forEach(function (line, index) {
            var labelPlan = { segments: [{ type: 'text', text: line, width: helvBold.widthOfTextAtSize(line, 9), bold: true }] };
            labelPlan.width = labelPlan.segments[0].width;
            placeLine(labelPlan, MARGIN + 12, boxY - index * 11, 9, pagePlan, null);
            boxLineRect(labelPlan, 9);
            chunk.labelPlans.push(labelPlan);
          });
          boxY -= chunk.labelLines.length * 11 + 2;
        }
        chunk.bodyPlans = [];
        chunk.lines.forEach(function (line, index) {
          placeLine(line, MARGIN + 12, boxY - index * BODY_LEAD, 11, pagePlan, item.linkColor);
          boxLineRect(line, 11);
          chunk.bodyPlans.push(line);
        });
      }
    }

    // Header measurement is part of the same plan; title and metadata are not
    // rewrapped while drawing.
    var titleSize = 24;
    var titleLines = wrapLine(helvBold, String(renderMetadata.title || 'Untitled Conversation'), titleSize, CONTENT_W - 24);
    while (titleLines.length > 2 && titleSize > 16) {
      titleSize -= 1;
      titleLines = wrapLine(helvBold, String(renderMetadata.title || 'Untitled Conversation'), titleSize, CONTENT_W - 24);
    }
    if (titleLines.length > 2) throw new Error('PDF title cannot fit in two lines at the minimum 16pt size; shorten the title and try again.');
    var metadataLines = [];
    ['Platform: ' + String(renderMetadata.platform || 'unknown'), renderMetadata.model ? 'Model: ' + String(renderMetadata.model) : '',
      metadataDate(renderMetadata) ? 'Date: ' + String(metadataDate(renderMetadata)) : '', 'Messages: ' + messages.length]
      .filter(Boolean).forEach(function (line) { wrapLine(helv, line, 9, CONTENT_W - 24).forEach(function (wrapped) { metadataLines.push(wrapped); }); });
    var titleLead = lineLeading(titleSize);
    var headerHeight = 18 + titleLines.length * titleLead + 8 + metadataLines.length * 11 + 18;
    var headerTop = PAGE_TOP - 4;
    var headerBottom = headerTop - headerHeight;
    var headerTitlePlans = [];
    var headerCursor = headerTop - 14;
    titleLines.forEach(function (line) {
      headerTitlePlans.push({ text: line, x: MARGIN + 12, y: headerCursor - titleSize, size: titleSize,
        width: helvBold.widthOfTextAtSize(line, titleSize) });
      headerCursor -= titleLead;
    });
    headerCursor -= 8;
    var headerMetadataPlans = [];
    metadataLines.forEach(function (line) {
      headerMetadataPlans.push({ text: line, x: MARGIN + 12, y: headerCursor - 9, size: 9,
        width: helv.widthOfTextAtSize(line, 9) });
      headerCursor -= 11;
    });
    var plan = { pages: [], receiptLines: receiptLines, receiptInline: receiptInline, links: [], annotationEnabled: annotationEnabled,
      header: { titleLines: titleLines, titleSize: titleSize, metadataLines: metadataLines,
        titlePlans: headerTitlePlans, metadataPlans: headerMetadataPlans, top: headerTop,
        bottom: headerBottom, height: headerHeight } };
    function addPlanPage(first) {
      var pagePlan = { first: first, elements: [], links: [], cursor: first ? headerBottom - 14 : PAGE_TOP };
      plan.pages.push(pagePlan);
      return pagePlan;
    }
    var currentPage = addPlanPage(true);
    function available(pagePlan) { return pagePlan.cursor - contentBottom; }
    function anyRemaining(items) { return items.some(remaining); }
    function planMessage(name, items, messageIndex) {
      var firstSegment = true;
      var safety = 0;
      while (anyRemaining(items)) {
        if (++safety > 100000) throw new Error('PDF generation failed: message pagination made no progress.');
        var overhead = speakerOverhead(name);
        if (available(currentPage) <= overhead) { currentPage = addPlanPage(false); continue; }
        var capacity = available(currentPage);
        var used = overhead;
        var chunks = [];
        for (var itemIndex = 0; itemIndex < items.length; itemIndex++) {
          var item = items[itemIndex];
          if (!remaining(item)) continue;
          if (chunks.length === 0 && item.kind === 'heading') {
            var nextIndex = itemIndex + 1;
            while (nextIndex < items.length && !remaining(items[nextIndex])) nextIndex++;
            if (nextIndex < items.length) {
              var pairHeight = wholeHeight(item, true) + 2 + wholeHeight(items[nextIndex], true);
              var freshCapacity = PAGE_TOP - contentBottom - overhead;
              if (pairHeight <= freshCapacity && pairHeight > capacity - overhead) {
                currentPage = addPlanPage(false);
                break;
              }
            }
          }
          var firstCode = item.kind === 'code' && item.offset === 0;
          if (chunks.length === 0 && item.offset === 0 && item.kind !== 'paragraph' && item.kind !== 'code' && item.kind !== 'quote') {
            var freshForWhole = PAGE_TOP - contentBottom - overhead;
            var wholeForCurrent = wholeHeight(item, firstCode);
            if (wholeForCurrent <= freshForWhole && wholeForCurrent > capacity - overhead) {
              currentPage = addPlanPage(false);
              chunks = [];
              used = 0;
              break;
            }
          }
          if (chunks.length === 0 && item.offset === 0 && (item.kind === 'paragraph' || item.kind === 'code')) {
            var freshTextCapacity = PAGE_TOP - contentBottom - overhead;
            var wholeTextHeight = wholeHeight(item, firstCode);
            if (wholeTextHeight <= freshTextCapacity && wholeTextHeight > capacity - overhead) {
              currentPage = addPlanPage(false);
              chunks = [];
              used = 0;
              break;
            }
          }
          var chunk = chunkFor(item, capacity - used, firstCode);
          if (!chunk) {
            if (chunks.length > 0) break;
            var fresh = PAGE_TOP - contentBottom - overhead;
            var whole = wholeHeight(item, firstCode);
            if (item.kind === 'table' && item.headerRow.height + TABLE_LEAD + TABLE_CELL_PAD * 2 > fresh) {
              throw new Error('PDF table header plus one content line cannot fit on a fresh page; reduce its content and try again.');
            }
            if (whole > fresh && (item.kind === 'heading' || item.kind === 'rule' || item.kind === 'imageRow')) {
              throw new Error('PDF ' + item.kind + ' cannot fit on a fresh page; reduce its content and try again.');
            }
            currentPage = addPlanPage(false);
            chunks = [];
            used = 0;
            break;
          }
          if (!Number.isFinite(chunk.height)) throw new Error('PDF layout measured a non-finite ' + item.kind + ' height.');
          chunks.push({ item: item, chunk: chunk });
          used += chunk.height + 2;
          if (item.kind === 'rule' || item.kind === 'imageRow') item.rendered = true;
          else if (item.kind === 'table') { item.offset = chunk.nextOffset; item.lineOffset = chunk.nextLineOffset; }
          else if (item.kind === 'list') { item.offset = chunk.nextOffset; item.lineOffset = chunk.nextLineOffset; }
          else if (item.kind === 'quote') item.offset += chunk.count;
          else item.offset += chunk.count;
          if (remaining(item)) break;
        }
        if (chunks.length === 0) continue;
        var segment = { kind: 'message', name: name, messageIndex: messageIndex, first: firstSegment,
          speakerLines: wrapLine(helvBold, firstSegment ? name : name + ' · continued', 10, INNER_W),
          top: currentPage.cursor, height: used, chunks: chunks, surface: String((messages[messageIndex] || {}).role || '').toLowerCase() === 'user'
            ? userSurfaceColor : assistantSurfaceColor, rail: accentColor };
        segment.speakerPlans = segment.speakerLines.map(function (line, index) {
          var planned = { segments: [{ type: 'text', text: line, width: helvBold.widthOfTextAtSize(line, 10), bold: true }] };
          planned.width = planned.segments[0].width;
          placeLine(planned, MARGIN + 8, segment.top - 10 - index * 12, 10, currentPage, null);
          return planned;
        });
        currentPage.elements.push(segment);
        var contentTop = segment.top - 10 - segment.speakerLines.length * 12 - 5;
        chunks.forEach(function (entry) {
          placeChunk(entry.chunk, entry.item, contentTop, currentPage);
          contentTop -= entry.chunk.height + 2;
        });
        currentPage.cursor -= used;
        firstSegment = false;
      }
    }

    // Build one source-ordered event stream from every occurrence, including
    // skipped placeholders. A message's first event is anchored before its
    // first occurrence, so text remains searchable even when every image for
    // that message was skipped. Standalone/metadata occurrences retain their
    // actual ordinal instead of being moved around admitted-message media.
    var messageFirstOrdinal = [];
    sourceEvents.forEach(function (event) {
      var messageIndex = event.record && event.record.messageIndex;
      if (messageIndex !== null && messageIndex !== undefined && Number(messageIndex) >= 0) {
        var index = Number(messageIndex);
        if (!Number.isFinite(messageFirstOrdinal[index]) || event.ordinal < messageFirstOrdinal[index]) {
          messageFirstOrdinal[index] = event.ordinal;
        }
      }
    });
    var standaloneOrdinals = sourceEvents.filter(function (event) {
      var messageIndex = event.record && event.record.messageIndex;
      return messageIndex === null || messageIndex === undefined || Number(messageIndex) < 0;
    }).map(function (event) { return event.ordinal; });
    var firstStandaloneOrdinal = standaloneOrdinals.length ? Math.min.apply(Math, standaloneOrdinals) : null;
    var messageOrder = [];
    var knownOrdinals = messageFirstOrdinal.filter(function (value) { return Number.isFinite(value); });
    var maxOrdinal = knownOrdinals.length ? Math.max.apply(Math, knownOrdinals.concat([sourceEvents.length])) : sourceEvents.length;
    preparedMessages.forEach(function (_, index) {
      if (Number.isFinite(messageFirstOrdinal[index])) {
        messageOrder[index] = messageFirstOrdinal[index] - 0.25;
        return;
      }
      var previous = null;
      var next = null;
      for (var before = index - 1; before >= 0; before--) {
        if (Number.isFinite(messageFirstOrdinal[before])) { previous = messageFirstOrdinal[before]; break; }
      }
      for (var after = index + 1; after < messageFirstOrdinal.length; after++) {
        if (Number.isFinite(messageFirstOrdinal[after])) { next = messageFirstOrdinal[after]; break; }
      }
      messageOrder[index] = previous !== null && next !== null ? (previous + next) / 2 :
        (next !== null ? next - 0.5 : (previous !== null ? previous + 0.5 :
          (firstStandaloneOrdinal !== null ? firstStandaloneOrdinal - preparedMessages.length + index - 0.1 :
            maxOrdinal + index + 0.1)));
    });
    // Keep explicit anchors for every message, including messages with no
    // media record. Standalone metadata is merged by its collected ordinal;
    // anchors are never synthesized from admitted-media indexes.
    var messageAnchorEvents = preparedMessages.map(function (_, index) {
      return { kind: 'message-anchor', messageIndex: index, order: messageOrder[index], sourceIndex: index };
    });
    var eventStream = sourceEvents.concat(messageAnchorEvents).sort(function (a, b) {
      var aOrder = a.kind === 'message-anchor' ? a.order : a.ordinal;
      var bOrder = b.kind === 'message-anchor' ? b.order : b.ordinal;
      if (aOrder !== bOrder) return aOrder - bOrder;
      if (a.kind !== b.kind) return a.kind === 'message-anchor' ? -1 : 1;
      return (a.sourceIndex || 0) - (b.sourceIndex || 0);
    });
    var messageAnchorOrder = {};
    eventStream.forEach(function (event) {
      if (event.kind === 'message-anchor') messageAnchorOrder[event.messageIndex] = event.order;
    });
    var groupsByMessage = {};
    var standaloneEvents = [];
    var currentMessageGroup = null;
    sourceEvents.forEach(function (event) {
      var messageIndex = event.record && event.record.messageIndex;
      var isMessageOccurrence = messageIndex !== null && messageIndex !== undefined && Number(messageIndex) >= 0;
      if (!isMessageOccurrence) {
        currentMessageGroup = null;
        if (event.entry) standaloneEvents.push({ order: event.ordinal, entries: [event.entry] });
        return;
      }
      var index = Number(messageIndex);
      if (!currentMessageGroup || currentMessageGroup.messageIndex !== index) {
        currentMessageGroup = { messageIndex: index, order: event.ordinal, entries: [] };
        if (!groupsByMessage[index]) groupsByMessage[index] = [];
        groupsByMessage[index].push(currentMessageGroup);
      }
      if (event.entry) currentMessageGroup.entries.push(event.entry);
    });
    var renderEvents = preparedMessages.map(function (prepared, index) {
      var groups = groupsByMessage[index] || [];
      return { kind: 'message', order: messageAnchorOrder[index], index: index, prepared: prepared,
        firstMedia: groups.length ? groups[0].entries : [] };
    });
    preparedMessages.forEach(function (prepared, index) {
      var groups = groupsByMessage[index] || [];
      groups.slice(1).forEach(function (group) {
        if (group.entries.length) renderEvents.push({ kind: 'media', order: group.order, index: index,
          prepared: prepared, entries: group.entries });
      });
    });
    standaloneEvents.forEach(function (event) { renderEvents.push({ kind: 'standalone', order: event.order, entries: event.entries }); });
    renderEvents.sort(function (a, b) {
      if (a.order !== b.order) return a.order - b.order;
      if (a.kind === b.kind) return (a.index || 0) - (b.index || 0);
      return a.kind === 'message' ? -1 : 1;
    });
    renderEvents.forEach(function (event) {
      if (event.kind === 'message') {
        planMessage(speakerName(event.prepared.message), makeMessageItems(event.prepared, event.index, event.firstMedia), event.index);
      } else if (event.kind === 'media') {
        var mediaItems = makeImageRows(event.entries, PAGE_TOP - contentBottom - speakerOverhead(speakerName(event.prepared.message)));
        planMessage(speakerName(event.prepared.message), mediaItems, event.index);
      } else {
        var standaloneItems = makeImageRows(event.entries, PAGE_TOP - contentBottom - speakerOverhead('Conversation'));
        planMessage('Conversation', standaloneItems, -1);
      }
    });

    function addReceiptPlans() {
      function receiptElement(pagePlan, lines, top) {
        var planned = lines.map(function (line, index) {
          var textLine = { segments: [{ type: 'text', text: line, width: helv.widthOfTextAtSize(line, 8.5) }] };
          textLine.width = textLine.segments[0].width;
          placeLine(textLine, MARGIN, top - index * 11, 8.5, pagePlan, null);
          return textLine;
        });
        return { kind: 'receipt', lines: planned, top: top, height: lines.length * 11 + 16 };
      }
      var needed = receiptLines.length * 11 + 16;
      if (!receiptInline || available(currentPage) < needed) currentPage = addPlanPage(false);
      var top = currentPage.cursor - 8;
      var linesOnPage = [];
      receiptLines.forEach(function (line) {
        if (top < FOOTER_BOTTOM + 11 && linesOnPage.length) {
          currentPage.elements.push(receiptElement(currentPage, linesOnPage, currentPage.cursor - 8));
          currentPage.cursor -= linesOnPage.length * 11 + 16;
          currentPage = addPlanPage(false);
          linesOnPage = [];
          top = currentPage.cursor - 8;
        }
        linesOnPage.push(line);
        top -= 11;
      });
      if (linesOnPage.length) {
        currentPage.elements.push(receiptElement(currentPage, linesOnPage, currentPage.cursor - 8));
        currentPage.cursor -= linesOnPage.length * 11 + 16;
      }
    }
    addReceiptPlans();
    plan.footers = plan.pages.map(function (pagePlan, pageIndex) {
      var pageText = 'Page ' + (pageIndex + 1) + ' of ' + plan.pages.length;
      var pageWidth = helv.widthOfTextAtSize(pageText, 8);
      var footer = {
        rule: { x: MARGIN, y: 48, width: PAGE_W - MARGIN * 2 },
        label: { text: 'CinderACE Archive', x: MARGIN, y: 30, size: 8,
          width: helv.widthOfTextAtSize('CinderACE Archive', 8) },
        page: { text: pageText, x: PAGE_W - MARGIN - pageWidth, y: 30, size: 8, width: pageWidth }
      };
      if (footer.page.x < 0 || footer.page.x + footer.page.width > PAGE_W - MARGIN ||
          footer.page.y < 0 || footer.page.y + footer.page.size > 48 ||
          footer.label.x < 0 || footer.label.x + footer.label.width > PAGE_W - MARGIN) {
        throw new Error('PDF footer plan exceeds page bounds.');
      }
      return footer;
    });
    plan.pages.forEach(function (pagePlan) { pagePlan.links.forEach(function (link) { plan.links.push(link); }); });
    freezeValue(plan);

    function drawTextWithFonts(target, text, options) {
      var x = options.x;
      options.font.runs(text).forEach(function (run) {
        if (!run.text) return;
        target.drawText(run.text, Object.assign({}, options, { x: x, font: run.font }));
        x += run.font.widthOfTextAtSize(run.text, options.size);
      });
    }

    function drawLine(line, fallbackSize, fallbackColor) {
      line.segments.forEach(function (segment) {
        var font = segment.type === 'code' || segment.type === 'rawcode' ? courier :
          (segment.quote ? helvOblique : (segment.bold ? helvBold : helv));
        var size = segment.type === 'code' ? CODE_SIZE : fallbackSize;
        var textColor = segment.type === 'rawcode' ? codeTextColor :
          (segment.type === 'code' ? codeTextColor : (segment.type === 'link'
            ? (segment.linkColor || fallbackColor || inkColor) : fallbackColor));
        if (segment.type === 'code') page.drawRectangle({ x: segment.x, y: segment.top - size - 1,
          width: segment.width, height: size + 2, color: codePanelColor });
        drawTextWithFonts(page, segment.text, { x: segment.x + (segment.type === 'code' ? 2 : 0), y: segment.top - size,
          size: size, font: font, color: textColor || inkColor });
      });
    }
    function drawCard(card) {
      page.drawRectangle({ x: card.rect.x, y: card.rect.y, width: card.rect.width, height: card.rect.height,
        color: attachmentSurfaceColor, borderColor: codeBorderColor, borderWidth: 0.75 });
      card.textPlan.label.forEach(function (line) { drawLine(line, 9, attachmentTextColor); });
      card.textPlan.caption.forEach(function (line) { drawLine(line, 9, cardMutedColor); });
      card.textPlan.source.forEach(function (line) { drawLine(line, 8.5, cardMutedColor); });
      page.drawImage(card.entry.embedded, card.imageRect);
    }
    var pages = [];
    var page = null;
    plan.pages.forEach(function (pagePlan) {
      page = pdf.addPage([PAGE_W, PAGE_H]);
      pages.push(page);
      page.drawRectangle({ x: 0, y: 0, width: PAGE_W, height: PAGE_H, color: pageColor });
      if (pagePlan.first) {
        page.drawRectangle({ x: MARGIN - 8, y: plan.header.bottom, width: CONTENT_W + 16,
          height: plan.header.height, color: headerColor });
        page.drawLine({ start: { x: MARGIN - 8, y: plan.header.bottom }, end: { x: PAGE_W - MARGIN + 8, y: plan.header.bottom },
          thickness: 2, color: accentColor });
        plan.header.titlePlans.forEach(function (line) { drawTextWithFonts(page, line.text, { x: line.x, y: line.y,
          size: line.size, font: helvBold, color: inkColor }); });
        plan.header.metadataPlans.forEach(function (line) { drawTextWithFonts(page, line.text, { x: line.x, y: line.y,
          size: line.size, font: helv, color: mutedColor }); });
      }
      pagePlan.elements.forEach(function (element) {
        if (element.kind === 'message') {
          page.drawRectangle({ x: MARGIN - 8, y: element.top - element.height + 2, width: CONTENT_W + 16,
            height: element.height, color: element.surface });
          page.drawRectangle({ x: MARGIN - 8, y: element.top - element.height + 2, width: 3,
            height: element.height, color: element.rail });
          element.speakerPlans.forEach(function (line) {
            drawLine(line, 10, String((messages[element.messageIndex] || {}).role || '').toLowerCase() === 'user'
              ? userNameColor : assistantNameColor);
          });
          element.chunks.forEach(function (entry) {
            var item = entry.item;
            var chunk = entry.chunk;
            if (item.kind === 'table') {
              chunk.cellPlans.forEach(function (row) {
                row.cells.forEach(function (cell) {
                  page.drawRectangle({ x: cell.x, y: cell.y, width: cell.width, height: cell.height,
                    color: row.fill, borderColor: codeBorderColor, borderWidth: 0.5 });
                });
                row.cells.forEach(function (cell) {
                  cell.lines.forEach(function (line) { drawLine(line, TABLE_SIZE, item.textColor || inkColor); });
                });
              });
            } else if (item.kind === 'code') {
              page.drawRectangle({ x: chunk.panel.x, y: chunk.panel.y, width: chunk.panel.width, height: chunk.panel.height,
                color: codePanelColor, borderColor: codeBorderColor, borderWidth: 0.75 });
              chunk.labelPlans.forEach(function (line) { drawLine(line, 9, codeTextColor); });
              chunk.codeLinePlans.forEach(function (line) { drawLine(line, CODE_SIZE, codeTextColor); });
            } else if (item.kind === 'rule') {
              page.drawLine({ start: { x: chunk.rule.x, y: chunk.rule.y }, end: { x: chunk.rule.x + chunk.rule.width, y: chunk.rule.y },
                thickness: 0.75, color: accentColor });
            } else if (item.kind === 'imageRow') {
              chunk.cards.forEach(drawCard);
            } else if (item.kind === 'heading' || item.kind === 'paragraph') {
              chunk.lines.forEach(function (line) { drawLine(line, item.size || 11, item.textColor); });
            } else if (item.kind === 'list') {
              (chunk.markerLines || []).forEach(function (markerLine) { drawLine(markerLine, 11, item.textColor); });
              chunk.listItems.forEach(function (listItem) {
                listItem.lines.forEach(function (line) { drawLine(line, 11, item.textColor); });
              });
            } else if (item.kind === 'quote') {
              page.drawRectangle({ x: chunk.panel.x, y: chunk.panel.y, width: chunk.panel.width,
                height: chunk.panel.height, color: quoteSurfaceColor });
              page.drawRectangle({ x: chunk.rail.x, y: chunk.rail.y, width: chunk.rail.width,
                height: chunk.rail.height, color: accentColor });
              chunk.quoteLines.forEach(function (line) { drawLine(line, 11, item.textColor); });
            } else {
              page.drawRectangle({ x: chunk.panel.x, y: chunk.panel.y, width: chunk.panel.width,
                height: chunk.panel.height, color: item.fill });
              chunk.labelPlans.forEach(function (line) { drawLine(line, 9, item.textColor); });
              chunk.bodyPlans.forEach(function (line) { drawLine(line, 11, item.textColor); });
            }
          });
        } else if (element.kind === 'receipt') {
          element.lines.forEach(function (line) { drawLine(line, 8.5, mutedColor); });
        }
      });
    });
    var pageCount = pages.length;
    pages.forEach(function (target, index) {
      var footer = plan.footers[index];
      target.drawLine({ start: { x: footer.rule.x, y: footer.rule.y },
        end: { x: footer.rule.x + footer.rule.width, y: footer.rule.y }, thickness: 0.75, color: accentColor });
      drawTextWithFonts(target, footer.label.text, { x: footer.label.x, y: footer.label.y, size: footer.label.size, font: helv, color: footerColor });
      drawTextWithFonts(target, footer.page.text, { x: footer.page.x, y: footer.page.y, size: footer.page.size, font: helv, color: footerColor });
    });
    if (annotationEnabled) {
      plan.pages.forEach(function (pagePlan, pageIndex) {
        pagePlan.links.forEach(function (link) {
          if (!appendLinkAnnotation(pdf, pages[pageIndex], link, link.uri)) {
            throw new Error('PDF generation failed: planned link annotation could not be written; export aborted.');
          }
        });
      });
    }
    var bytes = await pdf.save();
    var header = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4]);
    if (header !== '%PDF-') throw new Error('PDF generation failed: produced bytes do not start with %PDF-.');
    return bytes;
  }

  var api = {
    generateConversationPdf: generateConversationPdfFinal,
    buildPdfFilename: buildPdfFilename,
    wrapLine: wrapLine,
    parseContentBlocks: parseContentBlocks,
    parseDetailedContent: parseDetailedContent,
    parseInlineRuns: parseInlineRuns,
    isStrictUri: isStrictUri,
    chooseLinkColor: chooseLinkColor,
    annotationCapability: annotationCapability,
    appendLinkAnnotation: appendLinkAnnotation,
    preflight: preflight,
    preflightMedia: preflightMedia,
    findUnsupportedText: findUnsupportedText,
    isWinAnsiCodePoint: isWinAnsiCodePoint,
    readPngDimensions: readPngDimensions,
    readJpegDimensions: readJpegDimensions,
    lineLeading: lineLeading,
    limits: LIMITS
  };

  root.CinderACEPdfExport = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
