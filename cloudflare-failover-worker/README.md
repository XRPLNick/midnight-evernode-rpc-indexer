# Cloudflare Edge Failover Worker for Midnight on Evernode

A zero-downtime, streaming HTTP + WebSocket failover proxy that sits on Cloudflare's global edge in front of 2+ independent Midnight RPC + Indexer instances running on Evernode.

## Features
- **Automatic Multi-Host Failover:** Routes GraphQL (`/api/v4/graphql`), JSON-RPC (`/rpc`), and WebSocket subscriptions (`wss://.../api/v4/graphql/ws`, `wss://.../rpc`) to your primary Evernode host and seamlessly fails over to standby replicas on `502/503/504` or connection timeouts.
- **Zero-Copy Response Streaming:** Passes upstream response streams straight through without buffering (staying well inside Workers' 128 MB memory limit).
- **Cluster Health Endpoint:** `GET /edge-health` checks every configured Evernode replica in parallel and reports synced block height, readiness, disk usage %, and latency.
- **Optional Constant-Time Edge Auth:** Set `EDGE_API_KEY` via `wrangler secret put EDGE_API_KEY` (verified with SHA-256 + `crypto.subtle.timingSafeEqual`).
- **Observability Built In:** Workers Logs and Traces enabled in `wrangler.jsonc` with structured JSON logs.

## Deploy
1. Deploy 2+ replicas across distinct Evernode hosts:
   ```bash
   node evernode-cli/deploy-cluster.mjs \
     --image ghcr.io/xrplnick/midnight-evernode-rpc-indexer:indexer-only \
     --replicas 2 \
     --network preview \
     --subdomain-prefix midnight-ha \
     --moments 12
   ```
2. Copy the printed comma-separated `UPSTREAM_ORIGINS` into `cloudflare-failover-worker/wrangler.jsonc`.
3. Install Wrangler and deploy:
   ```bash
   cd cloudflare-failover-worker
   npm install
   npx wrangler deploy
   # Optional: protect your edge endpoint with an API key
   npx wrangler secret put EDGE_API_KEY
   ```
4. Attach your custom domain (e.g., `rpc.yourdomain.com`) in Cloudflare Workers Custom Domains or `routes`.
