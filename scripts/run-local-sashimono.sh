#!/usr/bin/env bash
set -euo pipefail

# Local Sashimono emulator: runs the Evernode image using the same bind mount (/contract),
# port mappings (user_port, peer_port, gp_tcp_port_1, gp_tcp_port_2), and `run /contract`
# command that Evernode's Sashimono hp_manager.cpp uses in production.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

IMAGE_NAME="${IMAGE_NAME:-midnight-evernode-rpc-indexer:latest}"
CONTAINER_NAME="${CONTAINER_NAME:-midnight-evernode-local}"
CONTRACT_HOST_DIR="${CONTRACT_HOST_DIR:-$PROJECT_DIR/.local-sashimono-contract}"
MIDNIGHT_NETWORK="${MIDNIGHT_NETWORK:-dev}"
ENABLE_NODE="${ENABLE_NODE:-true}"
ENABLE_HPCORE="${ENABLE_HPCORE:-false}"
GP_TCP_PORT_1="${GP_TCP_PORT_1:-18088}"
GP_TCP_PORT_2="${GP_TCP_PORT_2:-19944}"
GP_PORT2_MODE="${GP_PORT2_MODE:-rpc}"
USER_PORT="${USER_PORT:-18081}"
PEER_PORT="${PEER_PORT:-22861}"
DETACH=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --image) IMAGE_NAME="$2"; shift 2 ;;
    --name) CONTAINER_NAME="$2"; shift 2 ;;
    --network) MIDNIGHT_NETWORK="$2"; shift 2 ;;
    --indexer-only) ENABLE_NODE="false"; shift ;;
    --with-hpcore) ENABLE_HPCORE="true"; shift ;;
    --gp-port-1) GP_TCP_PORT_1="$2"; shift 2 ;;
    --gp-port-2) GP_TCP_PORT_2="$2"; shift 2 ;;
    --gp-port2-mode) GP_PORT2_MODE="$2"; shift 2 ;;
    --contract-dir) CONTRACT_HOST_DIR="$2"; shift 2 ;;
    -d|--detach) DETACH=1; shift ;;
    --help|-h)
      cat <<EOF
Usage: $0 [options]

Options:
  --network <dev|preview|preprod|mainnet>   Midnight network (default: dev)
  --indexer-only                            Disable local midnight-node (set UPSTREAM_NODE_URL env)
  --with-hpcore                             Also launch HotPocket hpcore (requires /dev/fuse locally)
  --gp-port-1 <port>                        Public gateway port (default: 18088)
  --gp-port-2 <port>                        Direct RPC or P2P port (default: 19944)
  --gp-port2-mode <rpc|p2p>                 Port 2 mode (default: rpc)
  -d, --detach                              Run container in background
EOF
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

mkdir -p "$CONTRACT_HOST_DIR/midnight"

"$RUNTIME" rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true

EXTRA_FLAGS=()
if [[ "$DETACH" -eq 1 ]]; then
  EXTRA_FLAGS+=(-d)
else
  EXTRA_FLAGS+=(--rm -it)
fi

if [[ "$ENABLE_HPCORE" == "true" && -e /dev/fuse ]]; then
  EXTRA_FLAGS+=(--device /dev/fuse --cap-add SYS_ADMIN)
fi

ENV_FLAGS=(
  -e "MIDNIGHT_NETWORK=${MIDNIGHT_NETWORK}"
  -e "ENABLE_NODE=${ENABLE_NODE}"
  -e "ENABLE_HPCORE=${ENABLE_HPCORE}"
  -e "GP_TCP_PORT_1=${GP_TCP_PORT_1}"
  -e "GP_TCP_PORT_2=${GP_TCP_PORT_2}"
  -e "GP_PORT2_MODE=${GP_PORT2_MODE}"
  -e "SUPERVISOR_ECHO_LOGS=1"
)

for var in UPSTREAM_NODE_URL DB_SYNC_POSTGRES_CONNECTION_STRING BLOCKFROST_ID APP__INFRA__SECRET RPC_API_KEY MIDNIGHT_BOOTNODES MIDNIGHT_LANDLOCK; do
  if [[ -n "${!var:-}" ]]; then
    ENV_FLAGS+=(-e "${var}=${!var}")
  fi
done

echo "Starting ${CONTAINER_NAME} (${IMAGE_NAME}) via ${RUNTIME}"
echo "  Contract mount : ${CONTRACT_HOST_DIR} -> /contract"
echo "  Network        : ${MIDNIGHT_NETWORK} (enable_node=${ENABLE_NODE})"
echo "  Gateway URL    : http://127.0.0.1:${GP_TCP_PORT_1}"
echo "  GraphQL URL    : http://127.0.0.1:${GP_TCP_PORT_1}/api/v4/graphql"
echo "  JSON-RPC URL   : http://127.0.0.1:${GP_TCP_PORT_1}/rpc"
if [[ "$GP_PORT2_MODE" == "rpc" && "$ENABLE_NODE" == "true" ]]; then
  echo "  Direct RPC WS  : ws://127.0.0.1:${GP_TCP_PORT_2}"
fi

MOUNT_FLAGS=()
if [[ "$RUNTIME" == "podman" ]]; then
  # Relabel bind mount for SELinux-enforcing Linux hosts (e.g. Fedora/RHEL)
  MOUNT_FLAGS+=(-v "${CONTRACT_HOST_DIR}:/contract:Z")
else
  MOUNT_FLAGS+=(--mount "type=bind,source=${CONTRACT_HOST_DIR},target=/contract")
fi

exec "$RUNTIME" run \
  "${EXTRA_FLAGS[@]}" \
  --name "$CONTAINER_NAME" \
  --stop-signal=SIGINT \
  --stop-timeout=65 \
  -p "127.0.0.1:${USER_PORT}:${USER_PORT}" \
  -p "127.0.0.1:${PEER_PORT}:${PEER_PORT}" \
  -p "127.0.0.1:${GP_TCP_PORT_1}:${GP_TCP_PORT_1}" \
  -p "127.0.0.1:${GP_TCP_PORT_2}:${GP_TCP_PORT_2}" \
  "${MOUNT_FLAGS[@]}" \
  "${ENV_FLAGS[@]}" \
  "$IMAGE_NAME" \
  run /contract
