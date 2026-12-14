#!/usr/bin/env bash
set -euo pipefail

HOST="${1:-127.0.0.1}"
GP_PORT_1="${2:-18088}"
GP_PORT_2="${3:-19944}"
TIMEOUT_SECS="${TIMEOUT_SECS:-90}"

GATEWAY="http://${HOST}:${GP_PORT_1}"
DIRECT_RPC="http://${HOST}:${GP_PORT_2}"

AUTH_HEADER=()
if [[ -n "${RPC_API_KEY:-}" ]]; then
  AUTH_HEADER=(-H "X-API-Key: ${RPC_API_KEY}")
fi

echo "=== Waiting up to ${TIMEOUT_SECS}s for ${GATEWAY}/health ==="
deadline=$((SECONDS + TIMEOUT_SECS))
while (( SECONDS < deadline )); do
  if curl -fsS "${GATEWAY}/health" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done

echo ""
echo "=== 1. Gateway /health ==="
curl -fsS "${GATEWAY}/health" | jq .

echo ""
echo "=== 2. Gateway /status ==="
curl -fsS "${GATEWAY}/status" | jq '{healthy, uptimeSeconds, config, node, indexer}'

echo ""
echo "=== 3. Midnight Node JSON-RPC via Gateway (/rpc) ==="
curl -fsS -X POST "${GATEWAY}/rpc" \
  "${AUTH_HEADER[@]}" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"system_chain","params":[]}' | jq .

curl -fsS -X POST "${GATEWAY}/rpc" \
  "${AUTH_HEADER[@]}" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"chain_getHeader","params":[]}' | jq '{id, number: .result.number, parentHash: .result.parentHash}'

echo ""
echo "=== 4. Direct JSON-RPC via GP TCP Port 2 (${DIRECT_RPC}) ==="
curl -fsS -X POST "${DIRECT_RPC}/" \
  "${AUTH_HEADER[@]}" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":3,"method":"system_health","params":[]}' | jq .

echo ""
echo "=== 5. Midnight Indexer GraphQL API (/api/v4/graphql) ==="
curl -fsS -X POST "${GATEWAY}/api/v4/graphql" \
  "${AUTH_HEADER[@]}" \
  -H "Content-Type: application/json" \
  -d '{"query":"{ block { height hash timestamp } }"}' | jq .

echo ""
echo "=== 6. Indexer /live and /ready ==="
echo "  /live  -> HTTP $(curl -s -o /dev/null -w '%{http_code}' "${GATEWAY}/live")"
echo "  /ready -> HTTP $(curl -s -o /dev/null -w '%{http_code}' "${GATEWAY}/ready")"

echo ""
echo "ALL SMOKE CHECKS PASSED!"
