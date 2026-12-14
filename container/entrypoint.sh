#!/usr/bin/env bash
set -euo pipefail

# Sashimono invokes the container entrypoint with: run /contract
# Support both Sashimono's `run /contract` convention and direct local invocations.
MODE="${1:-run}"
CONTRACT_DIR="${2:-/contract}"

if [[ "$MODE" == "run" ]]; then
  export CONTRACT_DIR
  exec /usr/bin/node /opt/midnight-evernode/supervisor.mjs "$CONTRACT_DIR"
else
  # Pass through any other hpcore subcommands (e.g. `new`, `version`, `rekey`) directly.
  exec /usr/local/bin/hotpocket/hpcore "$@"
fi
