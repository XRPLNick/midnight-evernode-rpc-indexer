#!/usr/bin/env bash
# Export an atomic, WAL-safe Midnight Indexer SQLite snapshot (.tar.zst + .sha256).
# Per Midnight Ledger 9+, BOTH indexer.sqlite and ledger-db.sqlite MUST be backed up
# and restored together as a single atomic unit.
#
# Usage:
#   ./scripts/export-snapshot.sh [INDEXER_DATA_DIR] [OUTPUT_DIR]
#
# Example:
#   ./scripts/export-snapshot.sh ./.local-sashimono-contract/midnight/indexer ./snapshots

set -euo pipefail

DATA_DIR="${1:-/contract/midnight/indexer}"
OUT_DIR="${2:-./snapshots}"
IDX_DB="${DATA_DIR}/indexer.sqlite"
LED_DB="${DATA_DIR}/ledger-db.sqlite"

if [[ ! -f "${IDX_DB}" || ! -f "${LED_DB}" ]]; then
  echo "ERROR: Both ${IDX_DB} and ${LED_DB} must exist to export an atomic Ledger 9+ snapshot." >&2
  exit 1
fi

for bin in sqlite3 tar zstd sha256sum; do
  if ! command -v "${bin}" >/dev/null 2>&1; then
    echo "ERROR: Required tool '${bin}' is not installed." >&2
    exit 1
  fi
done

mkdir -p "${OUT_DIR}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
STAGE_DIR="$(mktemp -d "${OUT_DIR}/.snapshot-stage-${STAMP}.XXXXXX")"
trap 'rm -rf "${STAGE_DIR}"' EXIT

echo "[snapshot] Backing up indexer.sqlite (WAL-safe online backup)..."
sqlite3 "${IDX_DB}" ".backup '${STAGE_DIR}/indexer.sqlite'"

echo "[snapshot] Backing up ledger-db.sqlite (WAL-safe online backup)..."
sqlite3 "${LED_DB}" ".backup '${STAGE_DIR}/ledger-db.sqlite'"

OUT_ARCHIVE="${OUT_DIR}/midnight-indexer-snapshot-${STAMP}.tar.zst"
echo "[snapshot] Compressing into ${OUT_ARCHIVE}..."
tar --zstd -cf "${OUT_ARCHIVE}" -C "${STAGE_DIR}" indexer.sqlite ledger-db.sqlite

SHA256="$(sha256sum "${OUT_ARCHIVE}" | awk '{print $1}')"
echo "${SHA256}  $(basename "${OUT_ARCHIVE}")" > "${OUT_ARCHIVE}.sha256"
BYTES="$(stat -c%s "${OUT_ARCHIVE}")"

echo ""
echo "Snapshot ready!"
echo "  Archive : ${OUT_ARCHIVE} (${BYTES} bytes)"
echo "  SHA-256 : ${SHA256}"
echo ""
echo "Upload ${OUT_ARCHIVE} to Cloudflare R2 / S3 / GitHub Releases, then deploy with:"
echo "  --snapshot-url https://<your-cdn>/$(basename "${OUT_ARCHIVE}") \\"
echo "  --snapshot-sha256 ${SHA256}"
