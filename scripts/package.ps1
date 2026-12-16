# scripts/package.ps1 — Windows packaging entry point (REL-01, review-only).
#
# Packages CinderACE as a REVIEW-ONLY containment candidate ZIP. NOT a store
# submission artifact:
#   - the candidate must exceed the recorded public version and still requires
#     an owner check for any higher unpublished CWS dashboard draft.
#
# Content comes ONLY from the tracked inventory scripts/package-files.txt —
# the single source of truth shared with package.sh. Every entry is validated
# (safe relative POSIX path, exists, regular file, no duplicates) and the
# build fails closed otherwise. Entries are created with forward-slash names
# via System.IO.Compression so ZIP entries stay identical across platforms.
#
#
# Usage:  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package.ps1
# Verify: node scripts\verify-package.js "dist\<artifact>.zip" --write-evidence

param(
  [string]$OutputDir = "dist"
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

# Same-session fallback for verifier provenance (the durable record is the
# build-metadata sidecar written below, bound to the artifact by SHA-256).
$env:CINDERACE_PACKAGER = 'scripts/package.ps1'

$inventoryPath = 'scripts/package-files.txt'
if (-not (Test-Path $inventoryPath -PathType Leaf)) {
  throw "FAIL: packaging inventory $inventoryPath is missing"
}

# --- read + validate the inventory (same rules as package.sh) ---------------
$entries = New-Object System.Collections.Generic.List[string]
foreach ($raw in [System.IO.File]::ReadAllLines($inventoryPath)) {
  $entry = $raw.Trim()
  if ($entry.Length -eq 0 -or $entry.StartsWith('#')) { continue }
  if ($entry -match '\\') { throw "FAIL: inventory entry must use POSIX separators: $entry" }
  if ($entry -match '^\s' -or $entry -match '\s$') { throw "FAIL: inventory entry has surrounding whitespace: $entry" }
  if ($entry -match '\s') { throw "FAIL: inventory entry contains whitespace: $entry" }
  if ($entry.StartsWith('/') -or $entry -match '^[A-Za-z]:') { throw "FAIL: inventory entry must be relative: $entry" }
  if ($entry -match '\.\.') { throw "FAIL: inventory entry must not contain '..': $entry" }
  if ($entries -contains $entry) { throw "FAIL: duplicate inventory entry: $entry" }
  if (-not (Test-Path $entry -PathType Leaf)) {
    throw "FAIL: inventory entry does not exist (or is not a file): $entry"
  }
  $entries.Add($entry)
}
if ($entries.Count -eq 0) { throw "FAIL: inventory $inventoryPath produced zero entries" }

# --- candidate identity: current manifest version + exact source commit -----
$manifest = Get-Content 'manifest.json' -Raw | ConvertFrom-Json
$version = $manifest.version
if (-not $version) { throw "FAIL: could not read manifest version" }

$shortSha = 'nogit'
try {
  $gitSha = (& git rev-parse --short HEAD 2>$null)
  if ($LASTEXITCODE -eq 0 -and $gitSha) { $shortSha = $gitSha.Trim() }
} catch { }

$name = "cinderace-v$version-review-only-containment-candidate-$shortSha.zip"
if (-not (Test-Path $OutputDir -PathType Container)) {
  New-Item -ItemType Directory -Path $OutputDir | Out-Null
}
$zipPath = Join-Path $OutputDir $name
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }

# --- build the ZIP: forward-slash relative entries, fixed timestamp ---------
Add-Type -AssemblyName System.IO.Compression | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null

$zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($entry in $entries) {
    # POSIX separators are enforced by inventory validation; enforce again at
    # the entry-name boundary so no Windows backslash can ever leak in.
    $entryName = $entry.Replace('\', '/')
    $sourcePath = Join-Path $repoRoot ($entryName.Replace('/', [System.IO.Path]::DirectorySeparatorChar))
    $bytes = [System.IO.File]::ReadAllBytes($sourcePath)
    $zipEntry = $zip.CreateEntry($entryName, [System.IO.Compression.CompressionLevel]::Optimal)
    $zipEntry.LastWriteTime = [DateTime]::new(2000, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
    $stream = $zipEntry.Open()
    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Close() }
  }
} finally {
  $zip.Dispose()
}

if (-not (Test-Path $zipPath -PathType Leaf)) { throw "FAIL: zip creation failed for $zipPath" }
$zipSize = (Get-Item $zipPath).Length

# --- build-metadata sidecar (owned dist output, never shipped) --------------
# scripts/verify-package.js binds the packager provenance to THIS exact
# artifact by filename + SHA-256 + byte size, so no stale or unrelated env
# state can be trusted. The sidecar is regenerated on every build.
$sha256 = [System.Security.Cryptography.SHA256]::Create()
try {
  $hashBytes = $sha256.ComputeHash([System.IO.File]::ReadAllBytes($zipPath))
  $zipSha256 = ([System.BitConverter]::ToString($hashBytes)).Replace('-', '').ToLowerInvariant()
} finally {
  $sha256.Dispose()
}
$builtAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
$sidecar = [ordered]@{
  buildMetadataSchema = 'cinderace-build-metadata/v1'
  artifact            = (Split-Path -Leaf $zipPath)
  artifactSha256      = $zipSha256
  artifactBytes       = $zipSize
  packager            = 'scripts/package.ps1'
  builtAt             = $builtAt
  manifestVersion     = $version
  commitShort         = $shortSha
}
$sidecarPath = "$zipPath.build.json"
[System.IO.File]::WriteAllText(([System.IO.Path]::GetFullPath($sidecarPath)), ($sidecar | ConvertTo-Json), [System.Text.Encoding]::ASCII)

Write-Host ""
Write-Host "Built REVIEW-ONLY containment candidate: $zipPath"
Write-Host "  entries: $($entries.Count) files | size: $zipSize bytes"
Write-Host "  build metadata: $sidecarPath (bound to artifact by sha256)"
Write-Host ""
Write-Host "Labels (do not soften):"
Write-Host "  - review-only/provisional candidate from manifest v$version @ $shortSha"
Write-Host "  - CWS dashboard unpublished-version check: PENDING"
Write-Host "  - release status: BLOCKED (owner Store and cloud-destination checks pending)"
Write-Host ""
Write-Host "Next step (required):"
Write-Host ("  node scripts/verify-package.js `"$zipPath`" --write-evidence")
