// scripts/verify-package.js — zero-dependency CinderACE package verifier (REL-01).
//
// Verifies a built ZIP against the tracked packaging inventory
// (scripts/package-files.txt) and generates a release evidence file next to
// the artifact. No npm dependencies: the ZIP is parsed with a minimal local
// reader (central directory + local headers, store/deflate, CRC-32 check).
//
// Checks performed (all must pass; the build fails closed):
//   1. Inventory entries are unique, safe, relative POSIX paths.
//   2. Every inventory entry exists on disk and is a regular file.
//   3. ZIP entry set is EXACTLY the inventory set (no missing files, no extras).
//   4. No directory entries, no duplicate names, every name safe, CRC-32 valid.
//   5. Every ZIP entry is byte-identical to the reviewed source file on disk.
//   6. Every manifest-referenced runtime resource is included (service worker,
//      content scripts, web-accessible resources, pages, icons).
//   7. Every HTML-referenced local resource in shipped pages is included.
//   8. No forbidden dev/test/docs/diagnostic/git/evidence files (belt and
//      braces on top of the exact-set check).
//   9. Bundled platform-catalog.json parses and validates against the REAL
//      runtime validator; schema/catalog versions recorded with a refresh
//      reminder (dated observations, staleAfterDays horizon).
//  10. Runtime helper load order is present in the shipped pages.
//  11. The retired shared API credential identifier and X-API-Key auth header
//      are absent from every packaged runtime entry; only marker/count metadata
//      is recorded and no credential value is read or printed.
//
// Evidence labels are honest and never softened:
//   - public CWS item/version and published CRX metadata are recorded in the
//     release baseline;
//   - the candidate manifest must be higher than that baseline and the owner
//     must confirm that no higher unpublished dashboard draft exists;
//   - a new version is not expected to be byte-identical to the old package;
//   - package verification does not run live provider or cloud checks;
//     cloud artifacts are not independently inspected, and CWS actions remain;
//   - release status: BLOCKED pending owner Store checks
//   - candidate label: "release candidate — package verified; owner Store
//     checks pending"
//
// Usage:
//   node scripts/verify-package.js <path-to-zip> [--write-evidence]
//
// Never part of the store package.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const INVENTORY_PATH = 'scripts/package-files.txt';
const MANIFEST_PATH = 'manifest.json';
const CREDENTIAL_IDENTIFIER = 'API_SECRET';
const LEGACY_API_HEADER = 'X-API-Key';

// The catalog seam is Node-compatible; the verifier validates the REAL bundled
// catalog with the REAL runtime validator (never a frozen copy).
const catalogSeam = require('../platform-catalog.js');

// ---------------------------------------------------------------------------
// Inventory parsing + path safety
// ---------------------------------------------------------------------------

function isSafeRelPath(entry) {
  if (typeof entry !== 'string' || entry.length === 0) return { ok: false, reason: 'empty entry' };
  if (entry.includes('\\')) return { ok: false, reason: 'backslash separator' };
  if (entry.startsWith('/')) return { ok: false, reason: 'absolute path' };
  if (/^[A-Za-z]:/.test(entry)) return { ok: false, reason: 'drive-letter path' };
  if (/[\s\u0000-\u001f]/.test(entry)) return { ok: false, reason: 'whitespace/control characters' };
  if (entry.endsWith('/')) return { ok: false, reason: 'trailing slash (directory)' };
  if (entry.startsWith('-')) return { ok: false, reason: 'leading dash (zip argument injection)' };
  const segments = entry.split('/');
  for (const seg of segments) {
    if (seg.length === 0) return { ok: false, reason: 'empty path segment' };
    if (seg === '.' || seg === '..') return { ok: false, reason: `unsafe segment "${seg}"` };
  }
  return { ok: true, reason: null };
}

function parseInventoryText(text) {
  const entries = [];
  const errors = [];
  const seen = new Set();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const safety = isSafeRelPath(line);
    if (!safety.ok) {
      errors.push(`unsafe inventory entry (${safety.reason}): ${line}`);
      continue;
    }
    if (seen.has(line)) {
      errors.push(`duplicate inventory entry: ${line}`);
      continue;
    }
    seen.add(line);
    entries.push(line);
  }
  if (entries.length === 0) errors.push('inventory produced zero entries');
  return { entries, errors };
}

// ---------------------------------------------------------------------------
// Manifest + HTML closure
// ---------------------------------------------------------------------------

function manifestResources(manifest) {
  const out = new Set();
  const add = (v) => { if (typeof v === 'string' && v.length) out.add(v); };
  const bg = manifest.background || {};
  add(bg.service_worker);
  if (Array.isArray(bg.scripts)) bg.scripts.forEach(add);
  const action = manifest.action || {};
  add(action.default_popup);
  if (action.default_icon) {
    for (const v of Object.values(action.default_icon)) add(v);
  }
  if (manifest.side_panel && manifest.side_panel.default_path) add(manifest.side_panel.default_path);
  for (const cs of manifest.content_scripts || []) {
    for (const js of cs.js || []) add(js);
    for (const css of cs.css || []) add(css);
  }
  for (const war of manifest.web_accessible_resources || []) {
    for (const res of war.resources || []) add(res);
  }
  for (const v of Object.values(manifest.icons || {})) add(v);
  return [...out].sort();
}

function htmlLocalRefs(html) {
  const refs = new Set();
  const rx = /(?:\bsrc|\bhref)\s*=\s*"([^"]*)"/gi;
  let m;
  while ((m = rx.exec(html)) !== null) {
    const ref = m[1].trim();
    if (!ref) continue;
    if (ref.startsWith('#') || ref.startsWith('data:')) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) continue; // scheme: https:, mailto:, chrome:
    if (ref.startsWith('//')) continue;
    refs.add(ref);
  }
  return [...refs].sort();
}

// ---------------------------------------------------------------------------
// Forbidden content (dev/test/docs/diagnostics/git/evidence never ship)
// ---------------------------------------------------------------------------

function forbiddenEntryReason(entry) {
  const lower = entry.toLowerCase();
  const base = lower.split('/').pop();
  if (lower === 'tests' || lower.startsWith('tests/')) return 'test file';
  if (lower === 'scripts' || lower.startsWith('scripts/')) return 'tooling script';
  if (lower === '.git' || lower.startsWith('.git/')) return 'git data';
  if (lower.startsWith('dist/') || lower.startsWith('build/')) return 'generated artifact';
  // The vendored PDF library's MIT license is a required shipped resource;
  // ordinary repository docs remain forbidden from the store ZIP.
  if (lower === 'pdf-lib.license.md') return null;
  if (base.endsWith('.md')) return 'doc file';
  if (base.endsWith('.map')) return 'source map';
  if (base.endsWith('.log')) return 'log file';
  if (base.endsWith('.zip') || base.endsWith('.evidence.json')) return 'generated artifact';
  if (base.endsWith('.build.json')) return 'build metadata sidecar';
  if (base.endsWith('.sh') || base.endsWith('.ps1') || base.endsWith('.psm1')) return 'tooling script';
  if (base === 'package.json' || base === 'package-lock.json') return 'npm manifest';
  if (base === '.ds_store' || base === 'thumbs.db') return 'OS metadata';
  if (base.includes('diagnostic')) return 'diagnostic file';
  if (base.includes('-extract-test')) return 'dev extraction test file';
  if (base.endsWith('.env') || base.startsWith('.env.')) return 'environment/secret file';
  return null;
}

// ---------------------------------------------------------------------------
// Runtime helper load order (from the shipped page bytes)
// ---------------------------------------------------------------------------

const REQUIRED_PAGE_SCRIPT_ORDER = {
  'popup.html': [
    'jszip.min.js', 'export-themes.js', 'media-fetch.js',
    'notion-auth.js', 'notion-export.js',
    'gdrive-auth.js', 'gdrive-export.js', 'dropbox-auth.js', 'dropbox-export.js',
    'html-safe.js', 'export-core.js', 'platform-catalog.js', 'popup.js'
  ],
  'settings.html': ['settings.js']
};

function helperLoadOrderFindings(zipTexts) {
  const findings = [];
  for (const [page, order] of Object.entries(REQUIRED_PAGE_SCRIPT_ORDER)) {
    const html = zipTexts[page];
    if (typeof html !== 'string') {
      findings.push(`${page}: page missing from ZIP (cannot check helper load order)`);
      continue;
    }
    let prevAt = -1;
    for (const script of order) {
      const tag = `<script src="${script}"></script>`;
      const at = html.indexOf(tag);
      if (at === -1) {
        findings.push(`${page}: expected script tag not found: ${script}`);
        continue;
      }
      if (at < prevAt) findings.push(`${page}: ${script} loads out of the required order`);
      prevAt = at;
    }
  }

  const popupHtml = zipTexts['popup.html'];
  const popupRuntime = zipTexts['popup.js'];
  const lazyPdfResources = ['pdf-lib.min.js', 'fontkit.min.js', 'pdf-export.js'];
  if (typeof popupHtml === 'string') {
    for (const resource of lazyPdfResources) {
      if (popupHtml.includes(`<script src="${resource}"></script>`)) {
        findings.push(`popup.html: ${resource} must be loaded lazily by popup.js, not as a blocking script`);
      }
    }
  }
  if (typeof popupRuntime !== 'string') {
    findings.push('popup.js: runtime missing from ZIP (cannot check lazy PDF resources)');
  } else {
    for (const resource of lazyPdfResources) {
      if (!popupRuntime.includes(`'${resource}'`)) {
        findings.push(`popup.js: lazy PDF resource reference missing: ${resource}`);
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency ZIP reader (store + deflate, CRC-32 verified)
// ---------------------------------------------------------------------------

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      CRC_TABLE[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xFF];
  return (crc ^ -1) >>> 0;
}

function readZip(buf) {
  const errors = [];
  // Locate the End Of Central Directory record (scan backwards past any
  // trailing comment).
  const EOCD_SIG = 0x06054b50;
  let eocd = -1;
  const scanStart = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= scanStart; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd === -1) {
    return { errors: ['not a ZIP archive (End Of Central Directory not found)'], entries: [] };
  }
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    return { errors: ['ZIP64 archives are not supported by this verifier'], entries: [] };
  }

  const entries = [];
  const seenNames = new Map();
  let p = cdOffset;
  for (let n = 0; n < totalEntries; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      errors.push(`central directory entry ${n}: bad signature/overrun`);
      break;
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crcExpected = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const extAttrs = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    if (seenNames.has(name)) {
      errors.push(`duplicate ZIP entry name: ${name}`);
    } else {
      seenNames.set(name, true);
    }
    const isDir = name.endsWith('/') || (extAttrs & 0x10) !== 0;
    if (isDir) {
      errors.push(`directory entry present (not expected): ${name}`);
      continue;
    }
    // Local header: data starts after its own name/extra lengths.
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      errors.push(`${name}: bad local header`);
      continue;
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) {
      content = Buffer.from(data);
    } else if (method === 8) {
      try {
        content = zlib.inflateRawSync(data);
      } catch (err) {
        errors.push(`${name}: inflate failed (${err.message})`);
        continue;
      }
    } else {
      errors.push(`${name}: unsupported compression method ${method}`);
      continue;
    }
    if (content.length !== uncompSize) {
      errors.push(`${name}: uncompressed size mismatch (got ${content.length}, expected ${uncompSize})`);
    }
    const crcActual = crc32(content);
    entries.push({
      name,
      content,
      crcOk: crcActual === crcExpected,
      crcExpected,
      crcActual,
      encrypted: (flags & 0x1) !== 0
    });
    if ((flags & 0x1) !== 0) errors.push(`${name}: encrypted entry (not expected)`);
  }
  return { errors, entries };
}

// ---------------------------------------------------------------------------
// Credential containment (identifier only — the value is never read out)
// ---------------------------------------------------------------------------

function scanCredential(entries, identifier = CREDENTIAL_IDENTIFIER) {
  const needle = Buffer.from(identifier, 'utf8');
  const filesContaining = [];
  const referenceCounts = {};
  for (const entry of entries) {
    let count = 0;
    let idx = entry.content.indexOf(needle);
    while (idx !== -1) {
      count++;
      idx = entry.content.indexOf(needle, idx + needle.length);
    }
    if (count > 0) {
      filesContaining.push(entry.name);
      referenceCounts[entry.name] = count;
    }
  }
  return { filesContaining, referenceCounts, identifier };
}

// ---------------------------------------------------------------------------
// Git + evidence
// ---------------------------------------------------------------------------

function gitInfo() {
  const run = (args) => {
    try {
      return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  };
  const commit = run(['rev-parse', 'HEAD']);
  const commitShort = run(['rev-parse', '--short', 'HEAD']);
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  const statusOut = run(['status', '--porcelain']) || '';
  const dirty = statusOut.length > 0;
  return {
    commit: commit || '(git unavailable)',
    commitShort: commitShort || '(git unavailable)',
    branch: branch || '(git unavailable)',
    worktreeDirty: dirty,
    uncommittedFiles: dirty ? statusOut.split('\n').filter(Boolean) : []
  };
}

function compareManifestVersions(candidate, baseline) {
  const parse = (value) => {
    if (typeof value !== 'string' || !/^\d+(?:\.\d+){0,3}$/.test(value)) return null;
    const parts = value.split('.').map(Number);
    while (parts.length < 4) parts.push(0);
    return parts;
  };
  const left = parse(candidate);
  const right = parse(baseline);
  if (!left || !right) return null;
  for (let i = 0; i < 4; i++) {
    if (left[i] !== right[i]) return left[i] > right[i];
  }
  return false;
}

// Categories that the evidence records. Each is DERIVED from the actual
// verification results — never hardcoded true.
const CHECK_CATEGORIES = [
  'inventoryUniqueAndSafe',
  'inventoryFilesExist',
  'zipMatchesInventoryExactly',
  'noDirectoryOrDuplicateEntries',
  'entryBytesMatchSource',
  'manifestResourceClosure',
  'htmlResourceClosure',
  'noForbiddenContent',
  'catalogValidates',
  'helperLoadOrderPresent',
  'jsSourceMapClosure',
  'credentialContained',
  'crc32Valid'
];

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Packager provenance, resolved ONLY from bound build metadata (sidecar next
// to the artifact, bound by exact filename + SHA-256 + byte size) or, as a
// same-session fallback, the CINDERACE_PACKAGER environment variable. Stale
// or unrelated state is never trusted: a sidecar that exists but does not
// bind the exact artifact forces 'unspecified' even if an env var lingers.
function readBuildMetadata(zipPath, zipBuf) {
  const result = {
    sidecar: path.basename(`${zipPath}.build.json`),
    exists: false,
    bound: false,
    packager: null,
    binding: 'unspecified',
    reason: 'no build metadata sidecar next to the artifact'
  };
  const sidecarPath = `${zipPath}.build.json`;
  if (fs.existsSync(sidecarPath)) {
    result.exists = true;
    result.reason = 'unbound';
    try {
      const meta = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
      const reasons = [];
      if (meta.buildMetadataSchema !== 'cinderace-build-metadata/v1') {
        reasons.push('unknown buildMetadataSchema');
      }
      if (meta.artifact !== path.basename(zipPath)) {
        reasons.push('artifact filename mismatch');
      }
      if (meta.artifactSha256 !== sha256Hex(zipBuf)) {
        reasons.push('artifact SHA-256 mismatch');
      }
      if (meta.artifactBytes !== zipBuf.length) {
        reasons.push('artifact byte size mismatch');
      }
      if (typeof meta.packager !== 'string' || meta.packager.length === 0 ||
          !/^[\w./-]+$/.test(meta.packager)) {
        reasons.push('missing/unsafe packager field');
      }
      if (reasons.length === 0) {
        result.bound = true;
        result.packager = meta.packager;
        result.binding = 'sidecar';
        result.reason = null;
        result.builtAt = meta.builtAt || null;
        result.manifestVersion = meta.manifestVersion || null;
        result.commitShort = meta.commitShort || null;
      } else {
        result.reason = reasons.join('; ');
      }
    } catch (err) {
      result.reason = `unreadable build metadata (${err.message})`;
    }
  }
  // Environment fallback ONLY when no sidecar exists at all — a present-but-
  // unbound sidecar must never be papered over by ambient env state.
  if (!result.exists && process.env.CINDERACE_PACKAGER) {
    result.packager = process.env.CINDERACE_PACKAGER;
    result.binding = 'environment';
    result.reason = 'same-session environment variable (no sidecar present)';
  }
  return result;
}

function buildEvidence(artifact, inventory, checks, opts) {
  const now = opts.now || new Date();
  const manifest = opts.manifest;
  const catalog = opts.catalog;
  const git = opts.git;
  const packager = opts.packager || { packager: null, binding: 'unspecified', reason: 'no packager provenance supplied' };
  const releaseBaseline = opts.releaseBaseline || JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'release-baseline.json'), 'utf8')
  );
  const candidateIsNewer = compareManifestVersions(
    String(manifest.version), String(releaseBaseline.publicVersion)
  ) === true;
  const dashboardCheckClear = releaseBaseline.unpublishedDashboardVersionCheck === 'clear';
  const releaseBlockers = [];
  if (!candidateIsNewer) {
    releaseBlockers.push(`candidate manifest version ${manifest.version} must be higher than the known public version ${releaseBaseline.publicVersion}`);
  }
  if (!dashboardCheckClear) {
    releaseBlockers.push('CWS dashboard unpublished-version check is pending; confirm no draft exceeds the candidate before submission');
  }
  releaseBlockers.push('owner CWS listing/version, artwork, and submission checks remain pending');
  // Category truth is DERIVED, never hardcoded: a category may be recorded
  // true only when (a) structured per-category findings were supplied,
  // (b) that category actually produced zero findings, and (c) the overall
  // verification result passed. A failed result — or a synthetic result with
  // no structured findings — structurally CANNOT emit all-true categories.
  const categoryFindings = (checks && checks.categoryFindings) || null;
  const checkCategories = {};
  for (const cat of CHECK_CATEGORIES) {
    const catFindings = categoryFindings ? (categoryFindings[cat] || []) : null;
    checkCategories[cat] = checks.ok === true && catFindings !== null && catFindings.length === 0;
  }
  return {
    evidenceSchema: 'cinderace-release-evidence/v1',
    generatedAt: now.toISOString(),
    generatedBy: 'scripts/verify-package.js (zero-dependency)',
    candidateLabel: 'release candidate — package verified; owner Store checks pending',
    artifact: {
      file: artifact.file,
      sha256: artifact.sha256,
      bytes: artifact.bytes,
      fileCount: artifact.fileCount,
      entryList: artifact.entryList,
      entryNamesRelativePosix: true
    },
    source: {
      branch: git.branch,
      commit: git.commit,
      commitShort: git.commitShort,
      worktreeDirty: git.worktreeDirty,
      uncommittedFiles: git.uncommittedFiles,
      packagingInventory: INVENTORY_PATH,
      packager: packager.packager || 'unspecified',
      packagerBinding: packager.binding,
      packagerProvenance: packager.bound
        ? `bound to this exact artifact via build-metadata sidecar (${packager.sidecar}: filename + SHA-256 + byte size match)`
        : (packager.reason || 'unspecified'),
      buildMetadataSidecar: packager.sidecar,
      buildMetadataBound: packager.bound === true,
      platform: `${os.type()} ${os.release()} (${os.platform()})`,
      node: process.version
    },
    manifest: {
      version: manifest.version,
      manifestVersion: manifest.manifest_version,
      permissions: manifest.permissions
    },
    versionResolution: {
      storeItemId: releaseBaseline.storeItemId,
      knownPublicVersion: releaseBaseline.publicVersion,
      publishedCrxSha256: releaseBaseline.publishedCrx?.sha256 || null,
      manifestVersionInSource: manifest.version,
      candidateVersionHigherThanPublic: candidateIsNewer,
      dashboardDraftCheck: releaseBaseline.unpublishedDashboardVersionCheck,
      manifestVersionResolution: candidateIsNewer
        ? `PENDING — candidate ${manifest.version} is above known public version ${releaseBaseline.publicVersion}; confirm the dashboard has no higher unpublished draft before submission`
        : `BLOCKED — candidate ${manifest.version} must be higher than known public version ${releaseBaseline.publicVersion}`
    },
    catalog: {
      schemaVersion: catalog.schemaVersion,
      catalogVersion: catalog.catalogVersion,
      updatedAt: catalog.updatedAt,
      staleAfterDays: catalog.staleAfterDays,
      validated: catalog.validated,
      refreshReminder: `catalog observations are dated (updatedAt ${catalog.updatedAt}); refresh the bundled catalog before any release decision when observations exceed the ${catalog.staleAfterDays}-day stale horizon`
    },
    credentialContainment: {
      identifier: checks.credential.identifier,
      legacyHeaderIdentifier: checks.credential.legacyHeaderIdentifier,
      filesContaining: checks.credential.filesContaining,
      referenceCounts: checks.credential.referenceCounts,
      legacyHeaderFilesContaining: checks.credential.legacyHeaderFilesContaining,
      legacyHeaderReferenceCounts: checks.credential.legacyHeaderReferenceCounts,
      note: 'the package must contain neither the retired shared client key identifier nor its X-API-Key auth header; this package check does not prove live extraction or Store submission'
    },
    verification: checks.summary,
    verificationStatus: checks.ok ? 'PASS' : 'FAIL',
    limitations: {
      storeVersionEquivalence: 'NOT REQUIRED — a new version is not expected to be byte-identical to the published baseline; use the baseline for permission/session upgrade checks',
      installedExtensionChecks: 'NOT TESTED by package verification',
      realOauthChecks: 'NOT TESTED by package verification',
      liveProviderChecks: 'NOT TESTED by package verification',
      browserLiveSmoke: 'NOT TESTED by package verification'
    },
    releaseStatus: 'BLOCKED',
    releaseBlockers,
    checkCategories
  };
}

// ---------------------------------------------------------------------------
// Main verification flow
// ---------------------------------------------------------------------------

function verifyZip(zipPath, opts = {}) {
  const now = opts.now || new Date();
  const findings = [];
  // Every finding is routed into exactly one category bucket so the evidence
  // checkCategories can be DERIVED from the actual results (never hardcoded).
  const categoryFindings = {};
  for (const cat of CHECK_CATEGORIES) categoryFindings[cat] = [];
  const add = (cat, message) => {
    findings.push(message);
    categoryFindings[cat].push(message);
  };

  // --- 1. inventory ---
  const inventoryText = fs.readFileSync(path.join(REPO_ROOT, INVENTORY_PATH), 'utf8');
  const inv = parseInventoryText(inventoryText);
  for (const err of inv.errors) add('inventoryUniqueAndSafe', `inventory: ${err}`);
  const invSet = new Set(inv.entries);
  for (const entry of inv.entries) {
    const abs = path.join(REPO_ROOT, ...entry.split('/'));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      add('inventoryFilesExist', `inventory entry does not exist on disk (or is not a file): ${entry}`);
    }
    if (forbiddenEntryReason(entry)) {
      add('noForbiddenContent', `inventory lists forbidden content (${forbiddenEntryReason(entry)}): ${entry}`);
    }
  }

  // --- 2. zip ---
  const zipBuf = fs.readFileSync(zipPath);
  const zip = readZip(zipBuf);
  for (const err of zip.errors) add('noDirectoryOrDuplicateEntries', `zip: ${err}`);

  const zipNames = new Set(zip.entries.map((e) => e.name));
  for (const entry of inv.entries) {
    if (!zipNames.has(entry)) add('zipMatchesInventoryExactly', `zip: missing inventory entry: ${entry}`);
  }
  for (const name of zipNames) {
    if (!invSet.has(name)) add('zipMatchesInventoryExactly', `zip: EXTRA entry not in inventory: ${name}`);
    const reason = forbiddenEntryReason(name);
    if (reason) add('noForbiddenContent', `zip: forbidden content (${reason}): ${name}`);
    const safety = isSafeRelPath(name);
    if (!safety.ok) add('inventoryUniqueAndSafe', `zip: unsafe entry name (${safety.reason}): ${name}`);
  }

  // --- 3. byte-identical to reviewed source + CRC ---
  for (const entry of zip.entries) {
    const abs = path.join(REPO_ROOT, ...entry.name.split('/'));
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const disk = fs.readFileSync(abs);
      if (!disk.equals(entry.content)) {
        add('entryBytesMatchSource', `zip entry differs from reviewed source bytes: ${entry.name}`);
      }
    }
    if (!entry.crcOk) {
      add('crc32Valid', `zip entry CRC-32 mismatch: ${entry.name}`);
    }
  }

  // --- 3b. JavaScript source-map closure ------------------------------------
  // A shipped JS file may reference a source map only when that map is also
  // shipped in the exact inventory. Vendored runtime bundles are expected to
  // strip a missing-map trailer; this prevents a browser from making a
  // surprising network request or a verifier from accepting an orphan.
  for (const entry of zip.entries) {
    if (!entry.name.endsWith('.js')) continue;
    const source = entry.content.toString('utf8');
    const mapMatch = source.match(/(?:\/\/[#@]\s*sourceMappingURL=|\/\*[#@]\s*sourceMappingURL=)([^*\r\n]+?)(?:\*\/)?\s*$/m);
    if (!mapMatch) continue;
    const target = mapMatch[1].trim();
    const baseDir = path.posix.dirname(entry.name);
    const targetPath = path.posix.normalize(path.posix.join(baseDir, target));
    if (!isSafeRelPath(targetPath).ok || !zipNames.has(targetPath)) {
      add('jsSourceMapClosure', `javascript source-map reference is not closed: ${entry.name} → ${target}`);
    }
  }

  // --- 4. closures ---
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, MANIFEST_PATH), 'utf8'));
  } catch (err) {
    add('manifestResourceClosure', `manifest.json: unreadable (${err.message})`);
  }
  if (manifest) {
    for (const res of manifestResources(manifest)) {
      if (!invSet.has(res)) add('manifestResourceClosure', `closure: manifest-referenced resource missing from inventory: ${res}`);
    }
  }

  const zipTexts = {};
  for (const entry of zip.entries) {
    if (entry.name.endsWith('.html') || entry.name === 'popup.js') {
      zipTexts[entry.name] = entry.content.toString('utf8');
    }
  }
  for (const page of Object.keys(REQUIRED_PAGE_SCRIPT_ORDER)) {
    const html = zipTexts[page];
    if (typeof html !== 'string') continue; // already reported by load-order check
    for (const ref of htmlLocalRefs(html)) {
      if (!invSet.has(ref)) add('htmlResourceClosure', `closure: ${page} references resource missing from inventory: ${ref}`);
    }
  }

  // --- 5. helper load order ---
  for (const f of helperLoadOrderFindings(zipTexts)) add('helperLoadOrderPresent', `load-order: ${f}`);

  // --- 6. catalog ---
  let catalogRecord = {
    schemaVersion: null, catalogVersion: null, updatedAt: null,
    staleAfterDays: null, validated: false
  };
  const catalogEntry = zip.entries.find((e) => e.name === 'platform-catalog.json');
  if (!catalogEntry) {
    add('manifestResourceClosure', 'closure: bundled catalog platform-catalog.json missing from ZIP');
  } else {
    let parsed = null;
    try {
      parsed = JSON.parse(catalogEntry.content.toString('utf8'));
    } catch (err) {
      add('catalogValidates', `catalog: bundled platform-catalog.json is not valid JSON (${err.message})`);
    }
    if (parsed) {
      const validation = catalogSeam.validateCatalog(parsed, now);
      if (!validation.ok) {
        for (const err of validation.errors) add('catalogValidates', `catalog: bundled JSON fails validation: ${err}`);
      } else {
        catalogRecord = {
          schemaVersion: parsed.schemaVersion,
          catalogVersion: parsed.catalogVersion,
          updatedAt: parsed.updatedAt,
          staleAfterDays: parsed.staleAfterDays,
          validated: true
        };
      }
    }
  }

  // --- 7. retired shared-client-auth absence ---
  const credential = scanCredential(zip.entries);
  const legacyHeader = scanCredential(zip.entries, LEGACY_API_HEADER);
  const credentialFiles = [...new Set([...credential.filesContaining, ...legacyHeader.filesContaining])];
  if (credentialFiles.length > 0) {
    add('credentialContained', `retired shared client auth marker remains in packaged files: ${credentialFiles.join(', ')}`);
  }
  const sharedClientAuth = {
    identifier: credential.identifier,
    filesContaining: credential.filesContaining,
    referenceCounts: credential.referenceCounts,
    legacyHeaderIdentifier: legacyHeader.identifier,
    legacyHeaderFilesContaining: legacyHeader.filesContaining,
    legacyHeaderReferenceCounts: legacyHeader.referenceCounts,
  };

  // --- 8. summary + evidence ---
  const ok = findings.length === 0;
  const checks = {
    ok,
    findings,
    credential: sharedClientAuth,
    categoryFindings,
    summary: {
      inventoryEntries: inv.entries.length,
      zipEntries: zip.entries.length,
      missingEntries: inv.entries.filter((e) => !zipNames.has(e)),
      extraEntries: [...zipNames].filter((n) => !invSet.has(n)),
      allEntryBytesMatchSource: zip.entries.every((e) => {
        const abs = path.join(REPO_ROOT, ...e.name.split('/'));
        return fs.existsSync(abs) && fs.readFileSync(abs).equals(e.content);
      })
    }
  };

  const artifact = {
    file: path.basename(zipPath),
    sha256: sha256Hex(zipBuf),
    bytes: zipBuf.length,
    fileCount: zip.entries.length,
    entryList: zip.entries.map((e) => e.name)
  };

  // Packager provenance: bound sidecar > same-session env > unspecified.
  const packager = readBuildMetadata(zipPath, zipBuf);

  const evidence = manifest
    ? buildEvidence(artifact, inv, checks, {
        now, manifest, catalog: catalogRecord, git: gitInfo(), packager
      })
    : null;

  return { ok, findings, checks, evidence, artifact, catalog: catalogRecord, packager };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(argv) {
  const args = argv.slice(2);
  const zipPath = args.find((a) => !a.startsWith('--'));
  const writeEvidence = args.includes('--write-evidence');
  if (!zipPath) {
    console.error('usage: node scripts/verify-package.js <path-to-zip> [--write-evidence]');
    process.exitCode = 2;
    return;
  }
  if (!fs.existsSync(zipPath)) {
    console.error(`FAIL: artifact not found: ${zipPath}`);
    process.exitCode = 1;
    return;
  }

  const result = verifyZip(zipPath);
  const evPath = `${zipPath}.evidence.json`;

  // Evidence writing is gated on PASS: a failed verification NEVER writes an
  // evidence file (findings go to stderr; exit 1). Evidence is a PASS record.
  if (result.ok) {
    console.log('PASS — package verification (REL-01)');
    console.log(`  artifact:          ${result.artifact.file}`);
    console.log(`  sha256:            ${result.artifact.sha256}`);
    console.log(`  bytes:             ${result.artifact.bytes} · entries: ${result.artifact.fileCount}`);
    console.log(`  inventory:         ${result.checks.summary.inventoryEntries} files, exact set match, all bytes match source`);
    console.log(`  catalog:           schema ${result.catalog.schemaVersion} · ${result.catalog.catalogVersion} (updatedAt ${result.catalog.updatedAt})`);
    console.log(`  packager:          ${result.packager.packager || 'unspecified'} (binding: ${result.packager.binding})`);
    console.log('  client auth:       shared API key and X-API-Key header absent from package');
    console.log('  labels:            candidate version/draft check PENDING · release BLOCKED ·');
    console.log('                     Store checks PENDING; live extraction and cloud exports not tested by this check');
    if (writeEvidence && result.evidence) {
      fs.writeFileSync(evPath, `${JSON.stringify(result.evidence, null, 2)}\n`);
      console.log(`  evidence written:  ${evPath}`);
    }
  } else {
    console.error('FAIL — package verification findings (no evidence file written):');
    for (const f of result.findings) console.error(`  - ${f}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main(process.argv);
}

// Exported for focused REL-01 tests (pure helpers only; no side effects).
module.exports = {
  REPO_ROOT,
  INVENTORY_PATH,
  CREDENTIAL_IDENTIFIER,
  LEGACY_API_HEADER,
  CHECK_CATEGORIES,
  isSafeRelPath,
  parseInventoryText,
  manifestResources,
  htmlLocalRefs,
  forbiddenEntryReason,
  helperLoadOrderFindings,
  REQUIRED_PAGE_SCRIPT_ORDER,
  crc32,
  readZip,
  scanCredential,
  sha256Hex,
  gitInfo,
  readBuildMetadata,
  verifyZip,
  buildEvidence
};
