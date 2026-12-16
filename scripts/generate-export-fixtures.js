// Deterministic local HTML/PDF theme fixture harness. Development-only:
// scripts/package-files.txt intentionally does not include this file or output.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'tests', 'fixtures', 'export-themes');
const RENDERED = path.join(OUT, 'rendered');
const EDGE_RENDERED = path.join(OUT, '.edge-render');
const EDGE_PROFILE_PREFIX = 'profile-';
const EDGE_PROFILE_MARKER = '.cinderace-owned';
const EDGE_PROFILE_MARKER_CONTENT = 'Disposable Edge fixture profile.\n';
const PDFLib = require(path.join(ROOT, 'pdf-lib.min.js'));
global.PDFLib = PDFLib;
require(path.join(ROOT, 'media-fetch.js'));
require(path.join(ROOT, 'export-themes.js'));
const generator = require(path.join(ROOT, 'pdf-export.js'));

const FIXED_DATE = '2026-09-15T00:00:00.000Z';
const FIXTURES = [
  { file: 'light.pdf', exportTheme: 'default', platform: 'claude' },
  { file: 'dark.pdf', exportTheme: 'dark', platform: 'claude' },
  { file: 'claude-platform.pdf', exportTheme: 'platform', platform: 'claude' },
  { file: 'chatgpt-platform.pdf', exportTheme: 'platform', platform: 'chatgpt' },
  { file: 'cinderace.pdf', exportTheme: 'cinderace', platform: 'claude' }
];

function fixtureCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function fixturePngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const payload = Buffer.concat([typeBytes, data]);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(fixtureCrc32(payload));
  return Buffer.concat([header, payload, checksum]);
}

function makeFixturePng(width, height, first, second) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0;
    for (let x = 0; x < width; x++) {
      const color = (x + y) % 2 === 0 ? first : second;
      row[1 + x * 3] = color[0];
      row[2 + x * 3] = color[1];
      row[3 + x * 3] = color[2];
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    fixturePngChunk('IHDR', header),
    fixturePngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    fixturePngChunk('IEND', Buffer.alloc(0))
  ]);
}

const FIXTURE_MEDIA = [
  { messageIndex: 0, attachmentIndex: 0, kind: 'msg.images', ordinal: 1, occurrenceId: 'fixture-landscape',
    url: 'https://fixture.test/landscape.png', alt: 'Deterministic landscape card', type: 'image/png',
    base64: 'data:image/png;base64,' + makeFixturePng(320, 160, [232, 90, 50], [30, 120, 190]).toString('base64') },
  { messageIndex: 0, attachmentIndex: 1, kind: 'msg.images', ordinal: 2, occurrenceId: 'fixture-skipped',
    url: 'https://fixture.test/skipped.png', alt: 'Skipped occurrence stays numbered', error: 'fixture skip' },
  { messageIndex: 0, attachmentIndex: 2, kind: 'msg.images', ordinal: 3, occurrenceId: 'fixture-normal-a',
    url: 'https://fixture.test/normal-a.png', description: 'First paired normal card', type: 'image/png',
    base64: 'data:image/png;base64,' + makeFixturePng(200, 150, [45, 180, 100], [220, 210, 40]).toString('base64') },
  { messageIndex: null, attachmentIndex: 0, kind: 'metadata.image', ordinal: 4, occurrenceId: 'fixture-portrait',
    url: 'https://fixture.test/portrait.png', prompt: 'Deterministic portrait card', type: 'image/png',
    base64: 'data:image/png;base64,' + makeFixturePng(160, 320, [90, 40, 180], [220, 80, 150]).toString('base64') },
  { messageIndex: 1, attachmentIndex: 0, kind: 'msg.images', ordinal: 5, occurrenceId: 'fixture-normal-b',
    url: 'https://fixture.test/normal-b.png', name: 'Second paired normal card', type: 'image/png',
    base64: 'data:image/png;base64,' + makeFixturePng(150, 200, [20, 150, 210], [240, 120, 40]).toString('base64') },
  { messageIndex: 1, attachmentIndex: 1, kind: 'msg.images', ordinal: 6, occurrenceId: 'fixture-normal-c',
    url: 'https://fixture.test/normal-c.png', alt: 'Odd final normal card', type: 'image/png',
    base64: 'data:image/png;base64,' + makeFixturePng(120, 120, [200, 60, 60], [60, 190, 120]).toString('base64') },
  { messageIndex: 1, attachmentIndex: 2, kind: 'msg.images', ordinal: 7, occurrenceId: 'fixture-normal-d',
    url: 'https://fixture.test/normal-d.png', alt: 'Three-image final card', type: 'image/png',
    base64: 'data:image/png;base64,' + makeFixturePng(140, 140, [80, 170, 70], [210, 80, 190]).toString('base64') },
  { messageIndex: 2, attachmentIndex: 0, kind: 'msg.images', ordinal: 8, occurrenceId: 'fixture-image-only',
    url: 'https://fixture.test/image-only.png', alt: 'Image-only message card', type: 'image/png',
    base64: 'data:image/png;base64,' + makeFixturePng(180, 120, [40, 170, 190], [230, 230, 80]).toString('base64') }
];

function fixtureConversation(platform) {
  const longCode = Array.from({ length: 105 }, (_, index) =>
    `const value_${String(index).padStart(3, '0')} = ${index};`);
  return {
    metadata: {
      title: 'Shared Export Theme Fixture', platform, model: 'fixture-model',
      date: '2026-09-15', images: [{ url: 'https://fixture.test/portrait.png', prompt: 'Deterministic portrait card' }]
    },
    names: { user: 'Fixture User', ai: 'Fixture Assistant' },
    messages: [
      {
        role: 'user',
        content: '# Semantic fixture heading\n\nProse with `inline code`, [safe label](https://fixture.test/safe?q=1) and https://fixture.test/bare.\n\n- first list item\n- second list item\n\n> restrained quote\n> with a blank marker\n>\n> continuation\n\n---\n\n```javascript\nconst short = true;\n```\n\nMalformed [link](javascript:alert(1)) and `unclosed code stay literal.\n\n```\nunclosed fenced suffix\n# suffix stays literal',
        thinking: 'Thinking fixture: a bounded reasoning note.',
        attachments: [{ name: 'fixture-notes.txt', type: 'text/plain', extractedContent: 'Attachment content stays searchable.' }],
        images: [
          { url: 'https://fixture.test/landscape.png', alt: 'Deterministic landscape card' },
          { url: 'https://fixture.test/skipped.png', alt: 'Skipped occurrence stays numbered' },
          { url: 'https://fixture.test/normal-a.png', description: 'First paired normal card' }
        ]
      },
      {
        role: 'assistant',
        content: 'Research and a long fenced block follow. Unsafe javascript:alert(1) is still visible but not annotated.\n\n```javascript\n' + longCode.join('\n') + '\n```',
        research: 'Research fixture: semantic research text remains distinct from prose.',
        images: [
          { url: 'https://fixture.test/normal-b.png', name: 'Second paired normal card' },
          { url: 'https://fixture.test/normal-c.png', alt: 'Odd final normal card' },
          { url: 'https://fixture.test/normal-d.png', alt: 'Three-image final card' }
        ]
      },
      { role: 'user', content: '', images: [{ url: 'https://fixture.test/image-only.png', alt: 'Image-only message card' }] }
    ]
  };
}

function fixtureMedia() {
  return FIXTURE_MEDIA.map((record) => Object.assign({}, record));
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

function safeUnlink(filePath) {
  try { fs.unlinkSync(filePath); } catch (error) {
    if (error && error.code !== 'ENOENT') throw error;
  }
}

function uniquePaths(paths) {
  return [...new Set(paths.filter(Boolean).map((value) => path.normalize(value)))];
}

function documentedPopplerCandidates() {
  const relative = path.join('.cache', 'codex-runtimes', 'codex-primary-runtime',
    'dependencies', 'native', 'poppler', 'Library', 'bin', 'pdftoppm.exe');
  const candidates = [
    // Documented local runtime candidate used by this development environment.
    'C:/Program Files/Poppler/Library/bin/pdftoppm.exe',
    'C:/Program Files (x86)/Poppler/Library/bin/pdftoppm.exe',
    'C:/Program Files/poppler/bin/pdftoppm.exe',
    'C:/Program Files (x86)/poppler/bin/pdftoppm.exe'
  ];
  for (const root of [process.env.USERPROFILE, process.env.LOCALAPPDATA]) {
    if (root) candidates.push(path.join(root, relative));
  }
  return uniquePaths(candidates);
}

function pathPopplerCandidates() {
  const found = [];
  const command = process.platform === 'win32' ? 'where.exe' : 'which';
  for (const name of process.platform === 'win32' ? ['pdftoppm.exe', 'pdftoppm'] : ['pdftoppm']) {
    const result = spawnSync(command, [name], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (result.status === 0) {
      found.push(...String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()));
    }
  }
  // Also inspect PATH directly so a shell-specific `where` failure does not
  // make a valid PATH installation invisible.
  for (const directory of String(process.env.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    for (const name of process.platform === 'win32' ? ['pdftoppm.exe', 'pdftoppm'] : ['pdftoppm']) {
      found.push(path.join(directory, name));
    }
  }
  return uniquePaths(found);
}

function executableVersion(executable) {
  const result = spawnSync(executable, ['-v'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  const output = (result.stdout || result.stderr || '').trim();
  return {
    version: output,
    versionStatus: result.status,
    versionError: result.error ? String(result.error.message) : null
  };
}

function discoverPoppler() {
  const candidates = uniquePaths([...pathPopplerCandidates(), ...documentedPopplerCandidates()]);
  for (const candidate of candidates) {
    let stat;
    try { stat = fs.statSync(candidate); } catch { continue; }
    if (!stat.isFile()) continue;
    const version = executableVersion(candidate);
    if (version.versionStatus === 0) {
      return {
        path: candidate,
        found: true,
        status: 'ready',
        candidates,
        ...version
      };
    }
  }
  return {
    path: null,
    found: false,
    status: 'not-found-or-version-failed',
    candidates,
    version: null,
    versionStatus: null,
    versionError: 'No executable Poppler pdftoppm renderer was found on PATH or in documented local candidates.'
  };
}

function discoverEdge() {
  const edgePath = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  if (!fs.existsSync(edgePath)) {
    return {
      path: edgePath, found: false, status: 'not-found', version: null,
      versionStatus: null, versionError: 'Edge executable not found at the required path.'
    };
  }
  // Never execute Edge merely to discover its version. On some Windows
  // installations `msedge.exe --version` launches the normal browser broker
  // with the user's default profile and can leave an orphaned visible process
  // tree behind after this harness exits.
  const escapedPath = edgePath.replace(/'/g, "''");
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    `(Get-Item -LiteralPath '${escapedPath}').VersionInfo.ProductVersion`],
  { encoding: 'utf8', timeout: 15000, windowsHide: true });
  const version = (result.stdout || '').trim();
  return {
    path: edgePath,
    found: true,
    status: result.status === 0 && version ? 'ready' : 'version-failed',
    version,
    versionStatus: result.status,
    versionError: result.error ? String(result.error.message) :
      (result.status === 0 && version ? null : (result.stderr || 'FileVersionInfo lookup failed').trim())
  };
}

function powershellLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function isOwnedEdgeProfile(profile) {
  if (typeof profile !== 'string' || profile === '') return false;
  const resolved = path.resolve(profile);
  const root = path.resolve(EDGE_RENDERED);
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      relative.includes(path.sep) || !path.basename(resolved).startsWith(EDGE_PROFILE_PREFIX)) {
    return false;
  }
  try {
    return fs.readFileSync(path.join(resolved, EDGE_PROFILE_MARKER), 'utf8') === EDGE_PROFILE_MARKER_CONTENT;
  } catch (error) {
    return false;
  }
}

function requireOwnedEdgeProfile(profile) {
  if (!isOwnedEdgeProfile(profile)) {
    throw new Error('Refusing Edge process/profile cleanup: exact CinderACE ownership marker is missing or mismatched.');
  }
  return path.resolve(profile);
}

function edgeProcessCommandMatches(commandLine, profile) {
  if (!isOwnedEdgeProfile(profile) || typeof commandLine !== 'string') return false;
  const expected = ('--user-data-dir=' + path.resolve(profile)).toLowerCase();
  const normalized = commandLine.replace(/"/g, '').toLowerCase();
  const at = normalized.indexOf(expected);
  return at >= 0 && (at === 0 || /\s/.test(normalized[at - 1])) &&
    (at + expected.length === normalized.length || /\s/.test(normalized[at + expected.length]));
}

function edgeProcessCandidatePids(candidates, profile) {
  if (!Array.isArray(candidates)) return [];
  const pids = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || !edgeProcessCommandMatches(
      candidate.CommandLine || candidate.commandLine || '', profile)) continue;
    const pid = Number(candidate.ProcessId ?? candidate.processId ?? candidate.pid);
    if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue;
    seen.add(pid);
    pids.push(pid);
  }
  return pids;
}

function buildEdgeArguments(profile, pdfPath, pngPath) {
  const ownedProfile = requireOwnedEdgeProfile(profile);
  return [
    '--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    '--no-first-run', '--disable-extensions', '--disable-background-networking',
    '--disable-component-update', `--user-data-dir=${ownedProfile}`,
    '--window-size=1200,1600', `--screenshot=${pngPath}`, `file:///${pdfPath.replace(/\\/g, '/')}`
  ];
}

function cleanupEdgeProcessTree(profile) {
  const ownedProfile = requireOwnedEdgeProfile(profile);
  const enumerateScript = 'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress';
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', enumerateScript],
    { encoding: 'utf8', timeout: 30000, windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error('Edge process-tree cleanup failed or was refused.');
  }
  let candidates;
  try {
    const output = String(result.stdout || '').trim();
    candidates = output ? JSON.parse(output) : [];
  } catch (error) {
    throw new Error('Edge process-tree cleanup returned invalid process data.');
  }
  const pids = edgeProcessCandidatePids(
    Array.isArray(candidates) ? candidates : [candidates], ownedProfile
  );
  for (const pid of pids) {
    const kill = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'],
      { encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (kill.error || kill.status !== 0) {
      throw new Error('Edge process-tree cleanup failed or was refused.');
    }
  }
  return result;
}

function tryRenderWithEdge(edge, pdfPath, pngPath, options = {}) {
  safeUnlink(pngPath);
  if (options.enabled !== true) {
    return {
      attempted: false,
      ok: false,
      outputExists: false,
      blocker: 'Edge rendering is disabled by default. Set CINDERACE_ENABLE_EDGE_RENDER=1 for an explicit isolated probe.'
    };
  }
  if (!edge.found) return { attempted: false, ok: false, outputExists: false, blocker: 'Edge executable not found at the required path.' };
  fs.mkdirSync(EDGE_RENDERED, { recursive: true });
  const ownedProfile = fs.mkdtempSync(path.join(EDGE_RENDERED, 'profile-'));
  fs.writeFileSync(path.join(ownedProfile, EDGE_PROFILE_MARKER), EDGE_PROFILE_MARKER_CONTENT);
  const edgeArgs = buildEdgeArguments(ownedProfile, pdfPath, pngPath);
  const argumentList = edgeArgs.map(powershellLiteral).join(',');
  const script = [
    `$edge = ${powershellLiteral(edge.path)}`,
    `$arguments = @(${argumentList})`,
    '$process = Start-Process -FilePath $edge -ArgumentList $arguments -PassThru -WindowStyle Hidden',
    'if (-not $process.WaitForExit(30000)) { throw "Edge render timed out" }',
    'if ($process.ExitCode -ne 0) { throw "Edge render exited with code $($process.ExitCode)" }'
  ].join('; ');
  let result;
  let cleanupFailure = null;
  try {
    result = spawnSync('powershell.exe', ['-NoProfile', '-Command', script],
      { encoding: 'utf8', timeout: 45000, windowsHide: true });
  } finally {
    try {
      cleanupEdgeProcessTree(ownedProfile);
      fs.rmSync(ownedProfile, { recursive: true, force: true });
    } catch (error) {
      cleanupFailure = error;
    }
  }
  const validation = cleanupFailure
    ? { ok: false, reason: cleanupFailure.message }
    : validatePngFile(pngPath);
  if (!validation.ok) safeUnlink(pngPath);
  return {
    attempted: true,
    ok: !cleanupFailure && result.status === 0 && validation.ok,
    status: result && result.status,
    stdout: (result && result.stdout || '').trim(),
    stderr: (result && result.stderr || '').trim(),
    outputExists: validation.ok,
    png: validation.ok ? validation : null,
    blocker: cleanupFailure
      ? cleanupFailure.message
      : (validation.ok ? null : `Edge output was not a valid non-blank PNG (${validation.reason}); the CLI invocation did not expose a PDF-page rasterization result.`)
  };
}

function validatePngFile(filePath) {
  let bytes;
  try { bytes = fs.readFileSync(filePath); } catch (error) {
    return { ok: false, reason: error && error.code === 'ENOENT' ? 'output was not created' : String(error.message || error) };
  }
  if (bytes.length < 33 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    return { ok: false, reason: 'PNG signature is invalid' };
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const imageData = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const end = offset + 12 + length;
    if (end > bytes.length) return { ok: false, reason: 'PNG chunk exceeds file length' };
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR' && data.length >= 13) {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') imageData.push(data);
    offset = end;
    if (type === 'IEND') break;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!width || !height || bitDepth !== 8 || !channels || imageData.length === 0) {
    return { ok: false, reason: 'PNG is missing supported 8-bit image data' };
  }
  let inflated;
  try { inflated = zlib.inflateSync(Buffer.concat(imageData)); } catch (error) {
    return { ok: false, reason: `PNG image data is not decodable (${error.message})` };
  }
  const rowBytes = width * channels;
  if (inflated.length < (rowBytes + 1) * height) {
    return { ok: false, reason: 'PNG image data is truncated' };
  }
  const rows = [];
  let cursor = 0;
  let previous = Buffer.alloc(rowBytes);
  for (let rowIndex = 0; rowIndex < height; rowIndex++) {
    const filter = inflated[cursor++];
    const filtered = inflated.subarray(cursor, cursor + rowBytes);
    cursor += rowBytes;
    const row = Buffer.alloc(rowBytes);
    const bytesPerPixel = channels;
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= bytesPerPixel ? row[i - bytesPerPixel] : 0;
      const up = previous[i] || 0;
      const upLeft = i >= bytesPerPixel ? previous[i - bytesPerPixel] : 0;
      const value = filtered[i];
      if (filter === 0) row[i] = value;
      else if (filter === 1) row[i] = (value + left) & 255;
      else if (filter === 2) row[i] = (value + up) & 255;
      else if (filter === 3) row[i] = (value + Math.floor((left + up) / 2)) & 255;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        row[i] = (value + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 255;
      } else return { ok: false, reason: `PNG uses unsupported filter ${filter}` };
    }
    rows.push(row);
    previous = row;
  }
  // Alpha-only variation is still a visually uniform screenshot. Compare
  // visible color channels rather than treating transparent compositing data
  // as evidence that Edge rendered a PDF page.
  const visibleChannels = colorType === 6 ? 3 : colorType === 4 ? 1 : channels;
  const pixelKey = (row, start) => row.subarray(start, start + visibleChannels).toString('hex');
  const first = pixelKey(rows[0], 0);
  const varied = rows.some((row) => {
    for (let i = 0; i < row.length; i += channels) {
      if (pixelKey(row, i) !== first) return true;
    }
    return false;
  });
  if (!varied) return { ok: false, reason: 'PNG is a uniform blank/gray image' };
  return { ok: true, width, height, bytes: bytes.length, sha256: sha256(bytes) };
}

function cleanupHarnessOutputs(outputDirectory = OUT, renderedDirectory = path.join(outputDirectory, 'rendered')) {
  for (const fixture of FIXTURES) {
    safeUnlink(path.join(outputDirectory, fixture.file.replace(/\.pdf$/, '.png')));
  }
  if (!fs.existsSync(renderedDirectory)) return;
  const stems = FIXTURES.map((fixture) => fixture.file.replace(/\.pdf$/, ''));
  for (const name of fs.readdirSync(renderedDirectory)) {
    if (stems.some((stem) => new RegExp(`^${stem.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}-\\d+\\.png$`).test(name))) {
      safeUnlink(path.join(renderedDirectory, name));
    }
  }
}

function cleanupEdgeStaging() {
  // Filesystem-only cleanup for prior opt-in staging. Every profile must pass
  // the exact ownership-marker gate before it can be removed.
  if (!fs.existsSync(EDGE_RENDERED)) return;
  const owned = [];
  const refused = [];
  for (const name of fs.readdirSync(EDGE_RENDERED)) {
    const child = path.join(EDGE_RENDERED, name);
    let stat;
    try { stat = fs.statSync(child); } catch (error) { refused.push(child); continue; }
    if (!stat.isDirectory() || !name.startsWith(EDGE_PROFILE_PREFIX)) continue;
    if (!isOwnedEdgeProfile(child)) refused.push(child);
    else owned.push(child);
  }
  if (refused.length > 0) {
    throw new Error('Refusing Edge staging cleanup: unowned profile path(s) remain.');
  }
  owned.forEach((profile) => fs.rmSync(profile, { recursive: true, force: true }));
}

function renderWithPoppler(poppler, pdfPath, renderedDirectory, stem, pageCount) {
  const pages = [];
  if (!poppler.found) {
    return { attempted: false, ok: false, pageCount, pages, pngSha256: [], blocker: poppler.versionError };
  }
  fs.mkdirSync(renderedDirectory, { recursive: true });
  for (let page = 1; page <= pageCount; page++) {
    const outputBase = path.join(renderedDirectory, `${stem}-${page}`);
    const pngPath = `${outputBase}.png`;
    safeUnlink(pngPath);
    const result = spawnSync(poppler.path, [
      '-png', '-f', String(page), '-l', String(page), '-singlefile', pdfPath, outputBase
    ], { encoding: 'utf8', timeout: 60000, windowsHide: true });
    const validation = validatePngFile(pngPath);
    if (result.status !== 0 || !validation.ok) {
      safeUnlink(pngPath);
      return {
        attempted: true,
        ok: false,
        pageCount,
        pages,
        pngSha256: pages.map((entry) => entry.sha256),
        blocker: `Poppler failed on page ${page}: ${validation.ok ? `exit status ${result.status}` : validation.reason}`,
        status: result.status,
        stdout: (result.stdout || '').trim(),
        stderr: (result.stderr || '').trim()
      };
    }
    pages.push(Object.assign({ page, path: pngPath }, validation));
  }
  return {
    attempted: true,
    ok: pages.length === pageCount,
    pageCount,
    pages,
    pngSha256: pages.map((entry) => entry.sha256),
    blocker: null
  };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(RENDERED, { recursive: true });
  // Default runs do not discover, inspect, query, launch, or kill Edge
  // processes. They may clean only marker-verified harness-owned .edge-render
  // staging files/profiles left by a prior explicit opt-in run.
  cleanupHarnessOutputs();
  cleanupEdgeStaging();
  const oldRandom = Math.random;
  const edgeEnabled = process.env.CINDERACE_ENABLE_EDGE_RENDER === '1';
  // The normal evidence path is Poppler-only. Do not inspect, execute, or ask
  // PowerShell for metadata about Edge unless a human explicitly opts into the
  // isolated Edge probe. On this Windows installation even a VersionInfo
  // lookup can wake Edge's default-profile startup broker.
  const edge = edgeEnabled ? discoverEdge() : {
    path: null,
    found: false,
    status: 'disabled-by-default',
    version: null,
    versionStatus: null,
    versionError: null
  };
  const poppler = discoverPoppler();
  const records = [];
  try {
    for (const fixture of FIXTURES) {
      // pdf-lib uses Math.random for generated resource suffixes. Resetting it
      // makes the byte stream reproducible for this local harness only.
      Math.random = () => 0.3141592653589793;
      const bytes = await generator.generateConversationPdf(fixtureConversation(fixture.platform), {
        exportTheme: fixture.exportTheme,
        platform: fixture.platform,
        includeImages: true,
        fetchedImages: fixtureMedia(),
        fixedDate: FIXED_DATE
      });
      const pdfPath = path.join(OUT, fixture.file);
      fs.writeFileSync(pdfPath, Buffer.from(bytes));
      const parsed = await PDFLib.PDFDocument.load(bytes);
      records.push({
        file: fixture.file,
        theme: fixture.exportTheme,
        platform: fixture.platform,
        bytes: bytes.length,
        sha256: sha256(bytes),
        pdfPath,
        pageCount: parsed.getPageCount()
      });
    }
  } finally {
    Math.random = oldRandom;
  }

  const render = records.map((record) => {
    const stem = record.file.replace(/\.pdf$/, '');
    const pngPath = path.join(EDGE_RENDERED, `${stem}.png`);
    const edgeRender = tryRenderWithEdge(edge, record.pdfPath, pngPath, {
      enabled: edgeEnabled
    });
    const popplerRender = renderWithPoppler(
      poppler, record.pdfPath, RENDERED, stem, record.pageCount
    );
    return Object.assign({}, record, {
      pngs: popplerRender.pages,
      render: {
        edge: edgeRender,
        poppler: popplerRender,
        pageCount: record.pageCount,
        pngSha256: popplerRender.pngSha256
      }
    });
  });
  cleanupEdgeStaging();
  const report = {
    generatedAt: FIXED_DATE,
    reproducibility: 'Math.random and PDF metadata are fixed by this harness; rerun to verify identical SHA-256 values.',
    edge,
    poppler,
    outputDirectory: OUT,
    renderedDirectory: RENDERED,
    fixtures: render
  };
  const reportPath = path.join(OUT, 'render-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.stack || error.message || String(error));
    process.exitCode = 1;
  });
}

module.exports = {
  FIXED_DATE,
  FIXTURES,
  fixtureConversation,
  fixtureMedia,
  OUT,
  RENDERED,
  EDGE_RENDERED,
  EDGE_PROFILE_MARKER,
  EDGE_PROFILE_MARKER_CONTENT,
  cleanupHarnessOutputs,
  cleanupEdgeStaging,
  cleanupEdgeProcessTree,
  edgeProcessCandidatePids,
  edgeProcessCommandMatches,
  isOwnedEdgeProfile,
  buildEdgeArguments,
  discoverEdge,
  discoverPoppler,
  documentedPopplerCandidates,
  main,
  renderWithPoppler,
  sha256,
  tryRenderWithEdge,
  validatePngFile
};
