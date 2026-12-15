#!/usr/bin/env bash
# Install, enable, and start the autonomous Evernode Lease Renewer systemd --user service.
# Keeps your Midnight RPC + Indexer lease(s) continuously funded and renewed before expiry.
#
# Usage:
#   ./scripts/install-renewer-service.sh [--lease-file <path> | --cluster-file <path>] \
#     [--wallet-file <path>] [--moments 12] [--threshold-moments 3] [--interval-sec 900]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
NODE_BIN="$(command -v node)"

LEASE_FILE="${REPO_ROOT}/.evernode-lease.json"
CLUSTER_FILE=""
WALLET_FILE="${REPO_ROOT}/.evernode-mainnet-tenant.json"
MOMENTS="12"
THRESHOLD_MOMENTS="3"
INTERVAL_SEC="900"
SERVICE_NAME="midnight-evernode-renewer.service"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --lease-file) LEASE_FILE="$(realpath "$2")"; shift 2 ;;
    --cluster-file) CLUSTER_FILE="$(realpath "$2")"; shift 2 ;;
    --wallet-file) WALLET_FILE="$(realpath "$2")"; shift 2 ;;
    --moments) MOMENTS="$2"; shift 2 ;;
    --threshold-moments) THRESHOLD_MOMENTS="$2"; shift 2 ;;
    --interval-sec) INTERVAL_SEC="$2"; shift 2 ;;
    --help|-h)
      echo "Usage: $0 [--lease-file <path> | --cluster-file <path>] [--wallet-file <path>] [--moments 12] [--threshold-moments 3] [--interval-sec 900]"
      exit 0
      ;;
    *) echo "Unknown flag: $1" >&2; exit 1 ;;
  esac
done

if [[ ! -f "${WALLET_FILE}" ]]; then
  echo "ERROR: Wallet file not found at ${WALLET_FILE}" >&2
  exit 1
fi

TARGET_FLAG=""
if [[ -n "${CLUSTER_FILE}" ]]; then
  if [[ ! -f "${CLUSTER_FILE}" ]]; then
    echo "ERROR: Cluster file not found at ${CLUSTER_FILE}" >&2
    exit 1
  fi
  TARGET_FLAG="--cluster-file \"${CLUSTER_FILE}\""
else
  if [[ ! -f "${LEASE_FILE}" ]]; then
    echo "ERROR: Lease file not found at ${LEASE_FILE}" >&2
    exit 1
  fi
  TARGET_FLAG="--lease-file \"${LEASE_FILE}\""
fi

UNIT_DIR="${HOME}/.config/systemd/user"
UNIT_PATH="${UNIT_DIR}/${SERVICE_NAME}"
mkdir -p "${UNIT_DIR}"

cat > "${UNIT_PATH}" <<EOF
[Unit]
Description=Midnight RPC + Indexer Autonomous Evernode Lease Renewer
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${REPO_ROOT}
Environment=NODE_ENV=production
ExecStart=${NODE_BIN} ${REPO_ROOT}/evernode-cli/lease-renewer.mjs --daemon --wallet-file "${WALLET_FILE}" ${TARGET_FLAG} --moments ${MOMENTS} --threshold-moments ${THRESHOLD_MOMENTS} --interval-sec ${INTERVAL_SEC}
Restart=always
RestartSec=30
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
EOF

echo "Installed systemd user unit: ${UNIT_PATH}"
systemctl --user daemon-reload
systemctl --user enable --now "${SERVICE_NAME}"
systemctl --user restart "${SERVICE_NAME}"

echo ""
echo "Service status:"
systemctl --user --no-pager status "${SERVICE_NAME}" || true
echo ""
echo "Useful commands:"
echo "  View logs    : journalctl --user -u ${SERVICE_NAME} -f"
echo "  Stop service : systemctl --user disable --now ${SERVICE_NAME}"
echo "  Keep running when logged out (optional): loginctl enable-linger ${USER}"
