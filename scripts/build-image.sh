#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

IMAGE_NAME="${IMAGE_NAME:-midnight-evernode-rpc-indexer:latest}"
MIDNIGHT_NODE_TAG="${MIDNIGHT_NODE_TAG:-2.1.101}"
MIDNIGHT_INDEXER_TAG="${MIDNIGHT_INDEXER_TAG:-4.4.200-rc.1}"
PUSH=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag|-t) IMAGE_NAME="$2"; shift 2 ;;
    --node-tag) MIDNIGHT_NODE_TAG="$2"; shift 2 ;;
    --indexer-tag) MIDNIGHT_INDEXER_TAG="$2"; shift 2 ;;
    --push) PUSH=1; shift ;;
    --help|-h)
      echo "Usage: $0 [--tag <repo/image:tag>] [--node-tag 2.1.101] [--indexer-tag 4.4.200-rc.1] [--push]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if command -v docker >/dev/null 2>&1; then
  RUNTIME="docker"
elif command -v podman >/dev/null 2>&1; then
  RUNTIME="podman"
else
  echo "Neither docker nor podman found in PATH." >&2
  exit 1
fi

echo "Building ${IMAGE_NAME} with ${RUNTIME}"
echo "  MIDNIGHT_NODE_TAG=${MIDNIGHT_NODE_TAG}"
echo "  MIDNIGHT_INDEXER_TAG=${MIDNIGHT_INDEXER_TAG}"

"$RUNTIME" build \
  --format docker \
  --build-arg "MIDNIGHT_NODE_TAG=${MIDNIGHT_NODE_TAG}" \
  --build-arg "MIDNIGHT_INDEXER_TAG=${MIDNIGHT_INDEXER_TAG}" \
  -t "$IMAGE_NAME" \
  "$PROJECT_DIR"

echo "Build succeeded: ${IMAGE_NAME}"

if [[ "$PUSH" -eq 1 ]]; then
  echo "Pushing ${IMAGE_NAME}..."
  "$RUNTIME" push "$IMAGE_NAME"
fi
