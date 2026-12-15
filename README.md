# Midnight RPC + Indexer Node for Evernode

A production-hardened, Evernode Sashimono-compatible Docker container, multi-host HA cluster toolkit, Cloudflare Edge Failover Worker, and autonomous lease renewer for running a **Midnight Archive RPC Node** (`midnight-node`) + **Midnight Standalone SQLite Indexer** (`indexer-standalone`) + **HotPocket Control Plane** on Evernode.

## Architecture

```
Clients / Midnight Wallets / dApps
   │
   ├── (Optional HA Edge) Cloudflare Failover Worker (cloudflare-failover-worker/)
   │        ├── /edge-health               ──▶ parallel multi-host health aggregator
   │        └── HTTP/GraphQL/RPC/WSS       ──▶ ordered failover across N Evernode hosts
   │
   ▼
Evernode Host(s) (Sashimono v1.0.1+ rootless Docker + evrPanel Let's Encrypt TLS)
 ├── user_port (TCP)       ──▶ HotPocket (`hpcore`) ──▶ Control Contract (`status` | `logs` | `configure` | `restart` | `snapshot`)
 ├── peer_port (TCP + UDP) ──▶ HotPocket Mesh
 ├── gp_tcp_port_1 (TCP)   ──▶ Hardened Nginx Gateway (per-IP rate & conn limits, gzip, security headers)
 │                              ├── /api/v4/graphql (+ /ws) ──▶ indexer-standalone (127.0.0.1:48088, SQLite)
 │                              ├── /graphql (+ /ws)        ──▶ indexer-standalone (alias)
 │                              ├── /rpc (HTTP + WSS)       ──▶ local midnight-node (127.0.0.1:49944) OR external WSS RPC
 │                              ├── /metrics                ──▶ Prometheus exporter (optional METRICS_TOKEN)
 │                              ├── /live, /ready           ──▶ indexer-standalone probes
 │                              └── /health, /status        ──▶ supervisor telemetry (sync height, disk %, cgroup RAM)
 └── gp_tcp_port_2 (TCP)   ──▶ Direct JSON-RPC/WS (`GP_PORT2_MODE=rpc`) OR Midnight libp2p (`GP_PORT2_MODE=p2p`)

Persistent instance storage (bind-mounted by Sashimono):
 /contract/midnight/
   ├── node/       # midnight-node archive chain DB (optional snapshot bootstrap)
   ├── indexer/    # indexer.sqlite + ledger-db.sqlite (atomic Ledger 9+ pair)
   ├── snapshots/  # online WAL-safe .tar.zst + .sha256 backups created via HotPocket `snapshot`
   ├── secrets/    # mode-0600 secret files (never stored on-chain or in /proc/<pid>/environ)
   ├── control/    # owner-managed runtime config.json
   ├── logs/       # per-service logs (auto-trimmed at 25 MiB to protect disk quotas)
   └── status.json # live JSON snapshot updated every 5s
```

### Pinned Component Versions (Verified Compatible)
- **Midnight Node:** `midnightntwrk/midnight-node:2.1.101` (matches `midnight-indexer`'s `NODE_VERSIONS`)
- **Midnight Indexer:** `midnightntwrk/indexer-standalone:4.4.200-rc.1` (Rust single-binary + SQLite)
- **Evernode Runtime:** `evernode/sashimono:hp.latest-ubt.20.04-njs.20` (`hpcore`, `hpfs`, `hpws`)
- **Base OS:** `debian:trixie-slim` with `nginx`, `sqlite3`, `zstd`, `curl`, and isolated OpenSSL 1.1 for HotPocket.

### Public GHCR Images (Built Automatically via GitHub Actions)
- **Slim Indexer + RPC Gateway:** `ghcr.io/xrplnick/midnight-evernode-rpc-indexer:indexer-only` (runs cleanly on 2+ GB RAM Evernode hosts)
- **All-in-One Archive Node + Indexer:** `ghcr.io/xrplnick/midnight-evernode-rpc-indexer:latest` (for 16–32+ GB RAM hosts)
- Always target **Sashimono `v1.0.1+`** Evernode hosts (native `docker pull` supports `ghcr.io` directly) and prefer immutable commit-SHA tags (`:indexer-only-<sha>`) so hosts pull fresh updates without stale tag caching.

## Production Features

1. **Per-IP Rate Limiting & Connection Caps:** Nginx enforces `RATE_LIMIT_RPS` (default `30r/s`, burst `60`), `MAX_CONNS_PER_IP` (default `40`), JSON `429` responses, gzip compression, and security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`). Tune live via HotPocket without redeploying.
2. **Prometheus `/metrics` + Disk/RAM Telemetry:** Exposes `midnight_evernode_up`, `midnight_indexer_height`, `midnight_indexer_ready`, `midnight_disk_used_bytes`, `midnight_disk_quota_bytes`, `midnight_memory_used_bytes`, and `midnight_process_restarts_total`. Protect with `--metrics-token` if desired.
3. **Zero-SSH Remote Operations (HotPocket Control Plane):**
   - `node evernode-cli/control-cli.mjs status` — live sync height, disk/RAM usage, and process states
   - `node evernode-cli/control-cli.mjs logs --service midnight-indexer --lines 50` — owner-authenticated, secret-redacted log tailing
   - `node evernode-cli/control-cli.mjs snapshot` — triggers a WAL-safe online SQLite backup (`indexer.sqlite` + `ledger-db.sqlite` atomically)
   - `node evernode-cli/control-cli.mjs configure --rate-limit-rps 60 --rpc-api-key "..."` — hot-reloads Nginx/services in ~5s
4. **Atomic Snapshot Fast-Sync (`INDEXER_SNAPSHOT_URL`):** Eliminates multi-hour cold syncs when migrating or scaling replicas. Per Midnight Ledger 9+, both `indexer.sqlite` and `ledger-db.sqlite` are backed up and restored atomically with optional SHA-256 verification.
5. **Multi-Host HA Cluster + Cloudflare Edge Failover:** Deploy 2+ replicas across distinct Evernode hosts (`deploy-cluster.mjs`) behind the streaming `cloudflare-failover-worker/` for automatic HTTP + WebSocket failover.
6. **Autonomous `systemd --user` Lease Auto-Renewer:** Keeps single instances or full HA clusters continuously renewed before Evernode lease expiry (`scripts/install-renewer-service.sh`).

## Quick Start

### 1. Test Locally (Sashimono Emulator)
```bash
./scripts/build-image.sh --tag midnight-evernode-rpc-indexer:latest
./scripts/run-local-sashimono.sh --network dev --detach
./scripts/smoke-test.sh 127.0.0.1 18088 19944
```

### 2. Discover Sashimono v1.0.1+ Evernode Hosts
```bash
cd evernode-cli && npm install
node discover-hosts.mjs --network mainnet --profile indexer-only --min-rep 200
```

### 3. Deploy a Single Production Node (Native HTTPS via evrPanel)
```bash
node evernode-cli/deploy-evernode.mjs \
  --wallet-file ./.evernode-mainnet-tenant.json \
  --host rL4XSvxfcLRtTCEVQAk4Gbs24Lr3mrmuuP \
  --image ghcr.io/xrplnick/midnight-evernode-rpc-indexer:indexer-only \
  --subdomain midnight \
  --network preview \
  --enable-node false \
  --upstream-node-url wss://rpc.preview.midnight.network \
  --moments 12
```

### 4. Deploy a Multi-Host HA Cluster + Cloudflare Failover Edge
```bash
# Preview hosts & check XAH reserve (0.2 XAH per active lease) + EVR cost first:
node evernode-cli/deploy-cluster.mjs --replicas 2 --dry-run

# Deploy 2 independent Evernode replicas across distinct hosts/IPs:
node evernode-cli/deploy-cluster.mjs \
  --image ghcr.io/xrplnick/midnight-evernode-rpc-indexer:indexer-only \
  --replicas 2 \
  --network preview \
  --subdomain-prefix midnight-ha \
  --moments 12

# Deploy the Cloudflare Edge Failover Worker in front of both replicas:
cd cloudflare-failover-worker && npm install && npx wrangler deploy
```

### 5. Autonomous Lease Auto-Renewal (Cloud GitHub Actions or Local systemd)
**Cloud (Recommended — zero local background processes, runs 24/7 even when your PC is off):**
Set `EV_TENANT_ADDRESS` and `EV_TENANT_SECRET` in GitHub Repository Secrets. The included `.github/workflows/lease-renewer.yml` runs every 2 hours in stateless `--on-chain` mode, automatically discovering every active Evernode lease on your wallet and reconstructing exact on-chain expiry moments directly from Xahau `HookParameters` (`evnExtendLease` / `evnExtendSuccess`).

**Local (`systemd --user`):**
```bash
# Automatically renews .evernode-lease.json (or pass --cluster-file .evernode-cluster.json):
./scripts/install-renewer-service.sh --moments 12 --threshold-moments 3
journalctl --user -u midnight-evernode-renewer.service -f
```

### 6. Snapshot Export & Fast-Sync Bootstrap
```bash
# Export an atomic Ledger 9+ snapshot locally:
./scripts/export-snapshot.sh /path/to/midnight/indexer ./snapshots

# Or trigger an online backup inside a running Evernode container:
node evernode-cli/control-cli.mjs snapshot

# Deploy a new replica bootstrapped from a hosted .tar.zst snapshot:
node evernode-cli/deploy-evernode.mjs ... \
  --snapshot-url https://cdn.example.com/midnight-indexer-snapshot.tar.zst \
  --snapshot-sha256 <sha256-hex>
```

## Notes on Midnight Network & Future 3.0 Upgrades
- **Midnight Preview:** Currently live at `wss://rpc.preview.midnight.network` (`2.1.101`), matched by `indexer-standalone:4.4.200-rc.1`.
- **Midnight Preprod / Mainnet:** When running a local archive `midnight-node` (`ENABLE_NODE=true`), supply a synced `cardano-db-sync` PostgreSQL connection via `DB_SYNC_POSTGRES_CONNECTION_STRING` (or push it off-chain via `control-cli.mjs configure --db-sync-url ...`). For Blockfrost-hosted Preprod RPC, pass `--upstream-node-url "wss://rpc.midnight-preprod.blockfrost.io/?project_id=<ID>"`.
- **Upgrading to Midnight Node 3.x / Indexer 5.x:** Update `MIDNIGHT_NODE_TAG` and `MIDNIGHT_INDEXER_TAG` in `Dockerfile` (ensuring `NODE_VERSIONS` compatibility), push to `main` so GitHub Actions builds a fresh commit-SHA tag, and deploy the new tag onto your Evernode host(s).
