// html-safe.js — Shared HTML safety helpers for generated views (ACE-01).
//
// Loaded as a classic script by popup.html BEFORE popup.js. Exposes
// window.CinderACESafe and a Node-compatible
// module export so tests execute this exact runtime file, never a frozen copy.
//
// Scope (first bounded containment slice):
//   - escapeHtml: one shared "&"-first escaping semantic for text and
//     attribute contexts (double- and single-quoted) in generated HTML.
//   - safeMediaUrl: explicit narrow allowlist for image/media URLs emitted
//     into saved views. Rejects dangerous schemes (javascript:, data:text/html,
//     vbscript:, file:, absolute/remote URLs) and path traversal.
//
// This helper never rewrites or deletes ordinary source text; it only gates
// what may be emitted inside markup-sensitive positions.
(function (root) {
  'use strict';

  // Escape for both text and attribute contexts. Replacing "&" first prevents
  // entities already present in the source from decoding into markup:
  // source "&lt;" is emitted as "&amp;lt;", which renders as the literal
  // characters "&lt;" (ARCH-06). The helper is NOT idempotent — it must be
  // called exactly once, at the emission boundary, and never re-applied to
  // already-escaped output.
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Narrow allowlist for image/media URLs emitted into saved views.
  //
  // Allowed:
  //   1. data:image/{png,jpeg,jpg,gif,webp};base64,<payload> — locally
  //      embedded image data the product genuinely needs (FIRE_FETCHED_IMAGES
  //      embeds fetched raster images as base64 so exported HTML is
  //      self-contained).
  //   2. Relative bundle paths under images/ (e.g. images/image_001.png) —
  //      the file-path fallback the HTML ZIP export ships alongside.
  //
  // Rejected (returns null; caller must fall back to a safe relative path):
  //   javascript:, data:text/html, data:image/svg+xml, vbscript:, file:,
  //   http(s) remote URLs, absolute paths, traversal (../), whitespace
  //   tricks, embedded quotes/control characters.
  var DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/;
  var RELATIVE_IMAGE_RE = /^images\/[A-Za-z0-9._-]+$/;
  var FORBIDDEN_SCHEME_RE = /^(?:javascript|vbscript|file|blob|about|ms-|chrome|chrome-extension):/i;

  function safeMediaUrl(url) {
    if (typeof url !== 'string' || url.length === 0 || url.length > 2000000) {
      return null;
    }
    var candidate = url.trim();
    if (candidate !== url) {
      return null; // leading/trailing whitespace is a smuggling vector
    }
    // Control characters and quotes never belong in an emitted URL attribute.
    if (/[\u0000-\u001f\u007f"'`<>\\]/.test(candidate)) {
      return null;
    }
    if (DATA_IMAGE_RE.test(candidate)) {
      return candidate;
    }
    if (RELATIVE_IMAGE_RE.test(candidate) && candidate.indexOf('..') === -1) {
      return candidate;
    }
    // Explicitly guard the named dangerous schemes (defense in depth — the
    // allowlist above already excludes them, but keep the rejection legible
    // for audit and future maintainers).
    if (FORBIDDEN_SCHEME_RE.test(candidate)) {
      return null;
    }
    return null;
  }

  var api = {
    escapeHtml: escapeHtml,
    safeMediaUrl: safeMediaUrl
  };

  root.CinderACESafe = api;

  // Node-compatible export surface so the test harness requires this exact
  // file rather than a frozen excerpt.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
