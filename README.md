# Midnight RPC + Indexer Node for Evernode

An all-in-one, Evernode Sashimono-compatible Docker container and deployment toolkit that runs a **Midnight Archive RPC Node** (`midnight-node`), **Midnight Standalone SQLite Indexer** (`indexer-standalone`), **Nginx HTTP/WebSocket Gateway**, and **HotPocket Control Plane** inside an Evernode instance.

## Architecture

```
Evernode Host (Sashimono rootless Docker)
 ├── user_port (TCP)       ──▶ HotPocket (`hpcore`) ──▶ Control Contract (`status` / `configure` / `restart`)
 ├── peer_port (TCP + UDP) ──▶ HotPocket Mesh
 ├── gp_tcp_port_1 (TCP)   ──▶ Nginx Public Gateway
 │                              ├── /api/v4/graphql (+ /ws) ──▶ indexer-standalone (127.0.0.1:8088, SQLite)
 │                              ├── /api/v3/graphql (+ /ws) ──▶ indexer-standalone (alias)
 │                              ├── /graphql (+ /ws)        ──▶ indexer-standalone (alias)
 │                              ├── /rpc                    ──▶ midnight-node (127.0.0.1:9944, Archive WS/HTTP)
 │                              ├── /live, /ready           ──▶ indexer-standalone probes
 │                              └── /health, /status        ──▶ supervisor telemetry
 └── gp_tcp_port_2 (TCP)   ──▶ Direct JSON-RPC/WS (`GP_PORT2_MODE=rpc`) OR Midnight libp2p (`GP_PORT2_MODE=p2p`)

Persistent instance storage (bind-mounted by Sashimono):
 /contract/midnight/
   ├── node/       # midnight-node archive chain DB
   ├── indexer/    # indexer.sqlite + ledger-db.sqlite
   ├── secrets/    # mode-0600 secret files (APP__*_FILE, never in /proc/<pid>/environ)
   ├── control/    # owner-managed runtime config.json
   ├── logs/       # per-service logs
   └── status.json # live JSON snapshot updated every 5s
```

### Pinned Component Versions (Verified Compatible)
- **Midnight Node:** `midnightntwrk/midnight-node:2.1.101` (matches `midnight-indexer`'s `NODE_VERSIONS`)
- **Midnight Indexer:** `midnightntwrk/indexer-standalone:4.4.200-rc.1` (Rust single-binary + SQLite)
- **Evernode Runtime:** `evernode/sashimono:hp.latest-ubt.20.04-njs.20` (`hpcore`, `hpfs`, `hpws`)
- **Base OS:** `debian:trixie-slim` (provides glibc 2.41 + OpenSSL 3 for Midnight alongside isolated OpenSSL 1.1 / `libblake3` / `libfuse3` for HotPocket)

## Important Evernode & Midnight Requirements

1. **Host Hardware Specs:** Standard public Evernode slots default to `1 vCPU / 1 GB RAM / 2 GB disk`, which is too small for a live archive Midnight node. Use `evernode-cli/discover-hosts.mjs` to locate high-spec hosts, or configure your own Evernode host (`evernode config resources <ram_mb> <swap_mb> <disk_mb> 1`):
   - **Indexer-only mode (`ENABLE_NODE=false`, external Midnight RPC):** ~2 GB RAM, 10+ GB disk
   - **Self-contained Devnet (`MIDNIGHT_NETWORK=dev`):** ~4 GB RAM, 10+ GB disk
   - **Preprod / Preview Archive + Indexer:** 16+ GB RAM, 40+ GB NVMe, 4+ vCPU
   - **Mainnet Archive + Indexer:** 32+ GB RAM, 320+ GB high-IOPS NVMe (60k+ IOPS), 4+ vCPU
2. **`cardano-db-sync` for Live Networks:** When `ENABLE_NODE=true` on `preprod`, `preview`, or `mainnet`, `midnight-node` requires a synced `cardano-db-sync` PostgreSQL connection (`DB_SYNC_POSTGRES_CONNECTION_STRING`). Only `MIDNIGHT_NETWORK=dev` (or `ENABLE_NODE=false` indexer-only mode) runs without `cardano-db-sync`.
3. **Secrets Stay Off-Chain:** `deploy-evernode.mjs` keeps Xahau `acquireLease` memos minimal and secret-free, then delivers `gp_tcp_port_1`, `gp_tcp_port_2`, `db_sync_url`, `blockfrost_id`, and `rpc_api_key` directly over the owner-authenticated HotPocket WebSocket.
4. **Lease Auto-Renewal:** Evernode wipes `/contract` if a lease expires. Keep `lease-renewer.mjs --daemon` running (or scheduled via cron/systemd) for persistent nodes.

## Quick Start

### 1. Build the Evernode Container Image
```bash
./scripts/build-image.sh --tag <your-dockerhub-user>/midnight-evernode-rpc-indexer:latest
```
*(Works with both `docker` and `podman`. Add `--push` once ready to publish to Docker Hub / GHCR for Evernode hosts to pull.)*

### 2. Test Locally (Sashimono Emulator)
Run the exact Sashimono bind-mount & port-mapping setup locally against a self-contained Midnight devnet:
```bash
./scripts/run-local-sashimono.sh --network dev --detach
./scripts/smoke-test.sh 127.0.0.1 18088 19944
```

### 3. Discover Qualifying Evernode Hosts
```bash
cd evernode-cli && npm install
node discover-hosts.mjs --network mainnet --profile preprod
# Or inspect the largest public hosts available:
node discover-hosts.mjs --network mainnet --all --limit 20
```

### 4. Deploy to Evernode
```bash
export EV_TENANT_ADDRESS="rYourTenantAddress"
export EV_TENANT_SECRET="sYourTenantSecret"
export DB_SYNC_POSTGRES_CONNECTION_STRING="postgresql://..."  # required for preprod/preview/mainnet with local node

node evernode-cli/deploy-evernode.mjs \
  --host rTargetHostAddress \
  --image yourdockerhubuser/midnight-evernode-rpc-indexer:latest \
  --network preprod \
  --moments 12
```

### 5. Monitor, Reconfigure & Auto-Renew Lease
```bash
# Live Midnight node + indexer telemetry via HotPocket read request
node evernode-cli/control-cli.mjs status

# Hot-update configuration or secrets without recreating the Evernode instance
node evernode-cli/control-cli.mjs configure --rpc-api-key "my-secret-token"
node evernode-cli/control-cli.mjs restart --target indexer

# Auto-renew lease before expiry
node evernode-cli/lease-renewer.mjs --daemon --moments 12 --threshold-moments 3
```
