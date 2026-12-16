#!/bin/bash
# Package CinderACE as a REVIEW-ONLY containment candidate ZIP (REL-01).
#
# This is NOT a store submission artifact and must not be treated as one:
#   - the candidate must exceed the recorded public version and still requires
#     an owner check for any higher unpublished CWS dashboard draft.
#
# The ZIP content comes ONLY from the tracked inventory scripts/package-files.txt
# (shared verbatim with scripts/package.ps1). Every entry is checked to exist
# and be a regular file before zipping; the build fails closed otherwise. ZIP
# entry names are the relative, forward-slashed paths from that file, so
# entries stay identical across platforms.
#
# Run the zero-dependency verifier after packaging:
#
#   node scripts/verify-package.js "dist/<artifact>.zip" --write-evidence

set -euo pipefail

cd "$(dirname "$0")" # always operate from the repo root

# Same-session fallback for verifier provenance (the durable record is the
# build-metadata sidecar written below, bound to the artifact by SHA-256).
export CINDERACE_PACKAGER="scripts/package.sh"

INVENTORY="scripts/package-files.txt"
DIST_DIR="dist"

if [ ! -f "$INVENTORY" ]; then
  echo "FAIL: packaging inventory $INVENTORY is missing" >&2
  exit 1
fi

FILES=""
SEEN=""
COUNT=0
while IFS= read -r line || [ -n "$line" ]; do
  entry=$(printf '%s' "$line" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  case "$entry" in
    ''|'#'*) continue ;;
  esac
  # Safety: only plain relative forward-slash paths are allowed.
  case "$entry" in
    *\ *|*[!0-9A-Za-z._/-]*) echo "FAIL: inventory entry has unsafe characters: $entry" >&2; exit 1 ;;
    /*|*:*) echo "FAIL: inventory entry must be relative POSIX: $entry" >&2; exit 1 ;;
    *..*) echo "FAIL: inventory entry must not contain '..': $entry" >&2; exit 1 ;;
  esac
  case "$SEEN" in
    *"|$entry|"*) echo "FAIL: duplicate inventory entry: $entry" >&2; exit 1 ;;
  esac
  if [ ! -f "$entry" ]; then
    echo "FAIL: inventory entry does not exist (or is not a file): $entry" >&2
    exit 1
  fi
  SEEN="$SEEN|$entry|"
  FILES="$FILES $entry"
  COUNT=$((COUNT + 1))
done < "$INVENTORY"

if [ "$COUNT" -eq 0 ]; then
  echo "FAIL: inventory $INVENTORY produced zero entries" >&2
  exit 1
fi

VERSION=$(grep '"version"' manifest.json | head -1 | sed 's/.*: "\(.*\)".*/\1/')
if [ -z "${VERSION:-}" ]; then
  echo "FAIL: could not read manifest version" >&2
  exit 1
fi

SHORTSHA=$(git rev-parse --short HEAD 2>/dev/null || printf 'nogit')
NAME="cinderace-v${VERSION}-review-only-containment-candidate-${SHORTSHA}.zip"

mkdir -p "$DIST_DIR"
rm -f "$DIST_DIR/$NAME"

# shellcheck disable=SC2086 # entries are validated above; word-splitting is intended
zip -X -q "$DIST_DIR/$NAME" $FILES
if [ ! -f "$DIST_DIR/$NAME" ]; then
  echo "FAIL: zip creation failed for $DIST_DIR/$NAME" >&2
  exit 1
fi

ZIP_COUNT=$(unzip -l "$DIST_DIR/$NAME" 2>/dev/null | tail -1 | awk '{print $2}')
SIZE=$(du -h "$DIST_DIR/$NAME" | cut -f1)

# Build-metadata sidecar (owned dist output, never shipped). The verifier
# binds packager provenance to THIS exact artifact by filename + SHA-256 +
# byte size, so no stale or unrelated env state is trusted. Regenerated
# on every build.
ZIP_SHA256=$( (sha256sum "$DIST_DIR/$NAME" 2>/dev/null || shasum -a 256 "$DIST_DIR/$NAME") | awk '{print $1}')
if [ -z "$ZIP_SHA256" ]; then
  echo "FAIL: could not compute artifact SHA-256 for build metadata" >&2
  exit 1
fi
BUILT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date +%Y-%m-%dT%H:%M:%SZ)
cat > "$DIST_DIR/$NAME.build.json" <<EOF
{
  "buildMetadataSchema": "cinderace-build-metadata/v1",
  "artifact": "$NAME",
  "artifactSha256": "$ZIP_SHA256",
  "artifactBytes": $(wc -c < "$DIST_DIR/$NAME" | tr -d '[:space:]'),
  "packager": "scripts/package.sh",
  "builtAt": "$BUILT_AT",
  "manifestVersion": "$VERSION",
  "commitShort": "$SHORTSHA"
}
EOF

echo "📦 Built REVIEW-ONLY containment candidate: $DIST_DIR/$NAME"
echo "   entries: ${ZIP_COUNT:-?} (inventory listed $COUNT files) · size: $SIZE"
echo "   build metadata: $DIST_DIR/$NAME.build.json (bound to artifact by sha256)"
echo ""
echo "⚠️  Labels (do not soften):"
echo "   - review-only/provisional candidate from manifest v${VERSION} @ ${SHORTSHA}"
echo "   - CWS dashboard unpublished-version check: PENDING"
echo "   - release status: BLOCKED (owner Store and cloud-destination checks pending)"
echo ""
echo "Next step (required):"
echo "  node scripts/verify-package.js \"$DIST_DIR/$NAME\" --write-evidence"
