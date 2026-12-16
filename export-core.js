// export-core.js — Pure ACE-02 helpers for popup.js handleExport.
//
// Loaded as a classic script by popup.html BEFORE popup.js. Exposes
// window.CinderACEExportCore and a Node-compatible module export so tests
// execute this exact runtime file, never a frozen copy.
//
// Scope (ACE-02 containment slice — popup-side helpers; background.js has only
// the intentionally scoped media bridge change):
//   - normalizeExportResult: one seam for every legacy scraper response
//     envelope ({data:{metadata,messages}}, {metadata,messages}, {error},
//     {data:{error}}). Never dereferences blindly; never reports success for
//     an empty or malformed result (RUNTIME-01, ARCH-14).
//   - freezeExportSnapshot / deepFreeze: immutable request snapshot captured
//     at export start (tab, settings, toggles, cloud targets) so later async
//     stages cannot be redirected by mutable popup state (RUNTIME-02).
//   - hasSourceDrifted / normalizeSourceKey: pure source-binding comparison
//     between the frozen tab and a live tab read (RUNTIME-04).
//   - exportCanPreservePartial: the ONLY partial-preservation policy in the
//     current architecture — a local save of already-captured messages.
// ACE-04 additions (still pure helpers only):
//   - getFormatDestinationError: the single format/destination compatibility
//     policy (DEST-01) — e.g. PDF has no cloud upload path in this build.
// ACE-05 removal: the old per-job PDF preview key helpers are gone with the
// retired print-preview system. A stale persisted preview payload key is inert
// local storage (see CONTAINMENT-NOTES); it is never read, migrated, or
// cleaned up here.
(function (root) {
  'use strict';

  // --- Result normalization (RUNTIME-01, ARCH-14) ---------------------------

  // Normalizes every legacy scraper response envelope into one model:
  //   { ok, data, warnings, partial, error }
  //
  // Usable shapes: { data: { metadata, messages } } and { metadata, messages }
  // (any unknown extra fields ride along inside `data` untouched).
  // Errors: top-level { error }, nested { data: { error } }.
  // Rejected (ok:false): null/missing/non-object envelopes, missing/null/
  // non-array messages, and messages: [] — an empty list is "no usable
  // conversation", never a success (ARCH-14).
  // Partial: if the envelope carries explicit warnings or coverage metadata
  // AND messages are non-empty, the result stays usable with `partial: true`
  // and the warnings surfaced — captured messages are never thrown away.
  function normalizeExportResult(response) {
    var result = { ok: false, data: null, warnings: [], partial: false, error: null };

    if (response === null || response === undefined || typeof response !== 'object') {
      result.error = 'No usable response from the page.';
      return result;
    }

    // Top-level { error } wins first.
    if (response.error !== undefined && response.error !== null && response.error !== '') {
      result.error = typeof response.error === 'string' ? response.error : String(response.error);
      return result;
    }

    // Legacy envelope: { success, data: { metadata, messages } } OR flat
    // { metadata, messages }. Only treat `data` as the payload when it is a
    // real object — { data: "string" } or { data: null } must not crash.
    var data = (response.data !== null && response.data !== undefined && typeof response.data === 'object')
      ? response.data
      : response;

    // Nested { data: { error } }.
    if (data.error !== undefined && data.error !== null && data.error !== '') {
      result.error = typeof data.error === 'string' ? data.error : String(data.error);
      return result;
    }

    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      result.error = 'No conversation data found on this page.';
      return result;
    }

    if (!Array.isArray(data.messages)) {
      // Missing, null or non-array messages: same honest rejection, no
      // undefined dereference downstream.
      result.error = 'No conversation data found on this page.';
      return result;
    }

    if (data.messages.length === 0) {
      result.error = 'The page returned no usable conversation (0 messages).';
      var emptyCoverage = data.metadata && data.metadata.coverage;
      if (emptyCoverage && typeof emptyCoverage === 'object') {
        var bit = function (value) { return value === true ? 'yes' : 'no'; };
        result.error += ' Coverage: ' +
          'steps=' + (Number.isFinite(emptyCoverage.iterations) ? emptyCoverage.iterations : '?') +
          ', elapsed=' + (Number.isFinite(emptyCoverage.elapsedMs)
            ? Math.round(emptyCoverage.elapsedMs / 1000) + 's' : '?') +
          ', oldest=' + bit(emptyCoverage.topReached) +
          ', newest=' + bit(emptyCoverage.bottomReached) +
          ', timeout=' + bit(emptyCoverage.timeBoundExceeded) +
          ', surfaceChanged=' + bit(emptyCoverage.currentSurfaceChanged) +
          ', containerReplaced=' + bit(emptyCoverage.scrollContainerReplaced) + '.';
      }
      // The extractor can return an empty partial result with a specific
      // discovery reason. Surface that reason so the popup does not erase the
      // only useful evidence behind the generic zero-message error.
      var captureWarnings = data.metadata && data.metadata.warnings;
      if (Array.isArray(captureWarnings)) {
        var reason = captureWarnings.find(function (warning) {
          return typeof warning === 'string' && warning.length > 0;
        });
        if (reason) result.error += ' ' + reason.slice(0, 240);
      }
      return result;
    }

    var reportedCoverage = data.metadata && data.metadata.coverage !== undefined
      ? data.metadata.coverage : response.coverage;
    if ((reportedCoverage && typeof reportedCoverage.usable === 'number' &&
         reportedCoverage.usable <= 0) ||
        data.messages.every(function (message) {
          return message && message.captureStatus === 'unresolved';
        })) {
      result.error = 'The page returned turns, but no usable message content was captured.';
      return result;
    }

    result.ok = true;
    result.data = data;

    // Partial capture: explicit warnings and/or coverage metadata. Non-fatal —
    // the non-empty archive is preserved and the partial state is surfaced to
    // the user instead of being silently flattened into a full success.
    var warnings = [];
    var warningSources = [response.warnings, data.warnings, data.metadata ? data.metadata.warnings : undefined];
    for (var i = 0; i < warningSources.length; i++) {
      var src = warningSources[i];
      if (Array.isArray(src)) {
        for (var j = 0; j < src.length; j++) {
          if (src[j] !== null && src[j] !== undefined && String(src[j]).length > 0) {
            warnings.push(String(src[j]));
          }
        }
      } else if (typeof src === 'string' && src.length > 0) {
        warnings.push(src);
      }
    }

    var coverage = (data.metadata && data.metadata.coverage !== undefined) ? data.metadata.coverage : response.coverage;
    if (coverage && typeof coverage === 'object') {
      if (coverage.partial === true || coverage.complete === false) {
        warnings.push('Coverage metadata reports a partial capture.');
      } else if (typeof coverage.covered === 'number' && typeof coverage.total === 'number' && coverage.covered < coverage.total) {
        warnings.push('Partial capture: ' + coverage.covered + ' of ' + coverage.total + ' messages.');
      }
    }

    result.warnings = warnings;
    result.partial = warnings.length > 0;
    return result;
  }

  // --- Immutable request snapshot (RUNTIME-02) -------------------------------

  // Recursively freezes plain objects/arrays. Returns the same value.
  function deepFreeze(value) {
    if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      var keys = Object.keys(value);
      for (var i = 0; i < keys.length; i++) {
        deepFreeze(value[keys[i]]);
      }
    }
    return value;
  }

  // Builds the frozen request snapshot for one export run. Callers pass the
  // values read ONCE at export start (from currentState/elements and the
  // active tab); every later stage must read this object instead.
  function freezeExportSnapshot(parts) {
    var p = parts || {};
    var t = p.tab || {};
    var s = p.settings || {};
    var names = s.names || {};
    var tg = p.toggles || {};
    var c = p.cloud || {};

    var snapshot = {
      capturedAt: new Date().toISOString(),
      tab: {
        id: (t.id === undefined || t.id === null) ? null : t.id,
        windowId: (t.windowId === undefined || t.windowId === null) ? null : t.windowId,
        url: typeof t.url === 'string' ? t.url : '',
        title: typeof t.title === 'string' ? t.title : ''
      },
      platform: (s.platform === undefined || s.platform === null) ? null : s.platform,
      format: (s.format === undefined || s.format === null) ? null : s.format,
      destination: (s.destination === undefined || s.destination === null) ? 'download' : s.destination,
      names: {
        user: (names.user === undefined || names.user === null) ? 'User' : names.user,
        ai: (names.ai === undefined || names.ai === null) ? 'Assistant' : names.ai
      },
      threadName: (s.threadName === undefined || s.threadName === null) ? '' : s.threadName,
      exportTheme: (s.exportTheme === undefined || s.exportTheme === null) ? 'default' : s.exportTheme,
      toggles: {
        includeImages: tg.includeImages === true,
        includeAudio: tg.includeAudio === true,
        diaryMode: tg.diaryMode === true
      },
      cloud: {
        notionPageId: (c.notionPageId === undefined || c.notionPageId === null) ? null : c.notionPageId,
        notionPageLabel: typeof c.notionPageLabel === 'string' ? c.notionPageLabel : '',
        gdriveFolderId: (c.gdriveFolderId === undefined || c.gdriveFolderId === null) ? null : c.gdriveFolderId,
        gdriveFolderLabel: typeof c.gdriveFolderLabel === 'string' ? c.gdriveFolderLabel : '',
        dropboxFolderPath: typeof c.dropboxFolderPath === 'string' ? c.dropboxFolderPath : '',
        dropboxFolderLabel: typeof c.dropboxFolderLabel === 'string' ? c.dropboxFolderLabel : ''
      }
    };
    return deepFreeze(snapshot);
  }

  // --- Source-binding drift (RUNTIME-02 / RUNTIME-04) ------------------------

  // Stable identity key for a tab URL: origin + path (query kept, hash and
  // trailing slash ignored). Returns null for anything unverifiable.
  function normalizeSourceKey(url) {
    if (typeof url !== 'string' || url.length === 0) {
      return null;
    }
    try {
      var u = new URL(url);
      var key = u.origin + u.pathname.replace(/\/+$/, '');
      if (u.search) {
        key += u.search;
      }
      return key;
    } catch (e) {
      return null;
    }
  }

  // True when the live tab can no longer be proven to be the export's frozen
  // source: different tab id, missing/unreadable tab, missing/unparseable URL
  // on either side, or a changed conversation path. Hash-only changes (anchor
  // scrolls) do NOT count as drift.
  function hasSourceDrifted(snapshot, liveTab) {
    if (!snapshot || !snapshot.tab || snapshot.tab.id === null || snapshot.tab.id === undefined) {
      return true;
    }
    if (!liveTab || liveTab.id !== snapshot.tab.id) {
      return true;
    }
    var expected = normalizeSourceKey(snapshot.tab.url);
    var actual = normalizeSourceKey(liveTab.url);
    // If either URL cannot be verified, the binding is unproven — fail closed.
    if (expected === null || actual === null) {
      return true;
    }
    return expected !== actual;
  }

  // --- Partial-preservation policy (RUNTIME-04) ------------------------------

  // The only safe explicit partial path in the current architecture is a
  // LOCAL save (single file or bulk ZIP to disk) of already-captured messages
  // without media. PDF (byte generation + download dispatch) and cloud
  // destinations involve further delivery actions, so a drift there must stop
  // the export honestly instead of delivering.
  function exportCanPreservePartial(snapshot) {
    if (!snapshot) {
      return false;
    }
    if (snapshot.format === 'pdf') {
      return false;
    }
    if (snapshot.destination !== 'download') {
      return false;
    }
    return true;
  }

  // --- ACE-04: destination/format compatibility (DEST-01, UX-02) -------------

  // Human-readable names for cloud destinations, used in honest rejection
  // reasons.
  var DESTINATION_NAMES = { gdrive: 'Google Drive', notion: 'Notion', dropbox: 'Dropbox' };

  // The ONE compatibility policy for format+destination pairs in this
  // containment build. Returns null when the pair is deliverable, otherwise
  // an honest user-facing reason why it cannot be done.
  //
  // This answers "can this route exist at all" — never "may this user use
  // it". Entitlement (Pro/free) gating lives in popup.js and is untouched
  // here.
  //
  // Current facts this policy encodes:
  //   - PDF is a directly downloaded file: this build has NO PDF upload path
  //     to any cloud destination, and no UI may promise one.
  //   - Notion receives structured blocks, not ZIP archives (bulk format).
  function getFormatDestinationError(format, destination) {
    var fmt = (format === undefined || format === null) ? '' : String(format);
    var dest = (destination === undefined || destination === null) ? '' : String(destination);

    if (fmt === 'pdf') {
      if (dest === 'download' || dest === '') {
        return null;
      }
      var cloudName = DESTINATION_NAMES[dest] || dest;
      return 'PDF export saves a .pdf file to your downloads — it cannot upload to ' + cloudName +
        '. Pick a file format for ' + cloudName + ', or keep PDF and export to Download.';
    }

    if (fmt === 'bulk' && dest === 'notion') {
      return 'ZIP export to Notion is not supported — use Download, Drive, or Dropbox.';
    }

    return null;
  }

  // --- ACE-05: per-job preview storage removed -------------------------------
  // Direct PDF generation needs no per-job storage:
  // the PDF bytes are produced and handed to chrome.downloads.download in
  // the same popup context, with nothing parked in chrome.storage.

  // Keep detailed warnings in metadata/receipts, but collapse repeated snapshot
  // conflicts in the small popup. Other causes of partial capture remain visible.
  function summarizeCaptureWarnings(warnings) {
    var conflicts = new Set();
    var remaining = [];
    (warnings || []).forEach(function (warning) {
      var text = String(warning);
      var match = /^Conflicting ChatGPT turn identity\/snapshot for (.+?) \(/.exec(text);
      if (match) conflicts.add(match[1]);
      else if (remaining.indexOf(text) === -1) remaining.push(text);
    });
    if (conflicts.size) {
      remaining = remaining.filter(function (text) {
        return text !== 'Coverage metadata reports a partial capture.';
      });
      remaining.unshift(conflicts.size + ' ChatGPT message identities had conflicting snapshots; ' +
        'saved the selected versions. Content fidelity needs review.');
    }
    return remaining.join('; ');
  }

  var api = {
    summarizeCaptureWarnings: summarizeCaptureWarnings,
    normalizeExportResult: normalizeExportResult,
    freezeExportSnapshot: freezeExportSnapshot,
    deepFreeze: deepFreeze,
    normalizeSourceKey: normalizeSourceKey,
    hasSourceDrifted: hasSourceDrifted,
    exportCanPreservePartial: exportCanPreservePartial,
    getFormatDestinationError: getFormatDestinationError
  };

  root.CinderACEExportCore = api;

  // Node-compatible export surface so the test harness requires this exact
  // file rather than a frozen excerpt.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
