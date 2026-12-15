#!/usr/bin/env node
/**
 * Deploy a production-hardened Midnight RPC + Indexer container onto an Evernode host.
 *
 * Workflow:
 *   1. Acquires a lease on the target Evernode host with your custom Docker/GHCR image
 *      (optionally appending evrPanel `--subdomain--<name>--proxyssl--false--contract--true`
 *      for automatic native Let's Encrypt wildcard HTTPS/WSS).
 *   2. Saves the lease metadata + HotPocket owner keypair immediately to `.evernode-lease.json` (0600).
 *   3. Extends the lease if `--moments > 1`.
 *   4. Connects directly to the instance's HotPocket WebSocket (`wss://<domain>:<user_port>`)
 *      and pushes GP ports, rate-limit tuning, and off-chain secrets (`db_sync_url`, `blockfrost_id`,
 *      `rpc_api_key`, `metrics_token`).
 */

import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LEASE_FILE,
  applyEvrPanelSubdomain,
  connectHotPocket,
  derivePublicSubdomainHost,
  extractSubdomainFromImage,
  initEvernodeNetwork,
  loadOrCreateHotPocketKeys,
  loadWalletCredentials,
  parseArgs,
  saveLeaseState,
  sendConsensusCommand,
} from "./lib/evernode.mjs";

export async function deployReplica({
  evernode,
  tenant,
  tenantAddress = "",
  hostAddress,
  image,
  subdomain = "",
  evernodeNetwork = "mainnet",
  midnightNetwork = "preview",
  enableNode = true,
  upstreamNodeUrl = "",
  gpPort2Mode = "rpc",
  bootnodes = "",
  dbSyncUrl = "",
  blockfrostId = "",
  rpcApiKey = "",
  metricsToken = "",
  corsOrigin = "*",
  rateLimitRps = 30,
  rateLimitBurst = 60,
  maxConnsPerIp = 40,
  snapshotUrl = "",
  snapshotSha256 = "",
  nodeSnapshotUrl = "",
  nodeSnapshotSha256 = "",
  hpPrivateKey = "",
  leaseFile = DEFAULT_LEASE_FILE,
  moments = 1,
  acquireTimeout = 240000,
}) {
  const effectiveImage = applyEvrPanelSubdomain(image, subdomain);
  const effectiveSubdomain = subdomain || extractSubdomainFromImage(effectiveImage);
  const contractId = crypto.randomUUID();
  const hpKeys = await loadOrCreateHotPocketKeys(hpPrivateKey);
  const initialExtraMoments = Math.max(0, Number(moments || 1) - 1);

  console.log(`Evernode network : ${evernodeNetwork}`);
  console.log(`Target host      : ${hostAddress}`);
  console.log(`Docker image     : ${effectiveImage}`);
  console.log(`Midnight network : ${midnightNetwork} (enableNode=${enableNode}, gpPort2Mode=${gpPort2Mode})`);
  if (effectiveSubdomain) console.log(`evrPanel sub     : ${effectiveSubdomain}`);
  console.log(`Contract UUID    : ${contractId}`);
  console.log(`Owner pubkey     : ${hpKeys.publicKeyHex}\n`);

  // Keep acquireLease memo compact and secret-free (Xahau memo limits + zero on-chain secret exposure).
  const bootEnv = {
    MIDNIGHT_NETWORK: midnightNetwork,
    ENABLE_NODE: String(enableNode),
    GP_PORT2_MODE: gpPort2Mode,
    AUTO_WIRE_CONTROL_CONTRACT: "true",
  };
  if (upstreamNodeUrl && !enableNode) bootEnv.UPSTREAM_NODE_URL = upstreamNodeUrl;
  if (snapshotUrl) bootEnv.INDEXER_SNAPSHOT_URL = snapshotUrl;
  if (snapshotSha256) bootEnv.INDEXER_SNAPSHOT_SHA256 = snapshotSha256;
  if (nodeSnapshotUrl) bootEnv.NODE_SNAPSHOT_URL = nodeSnapshotUrl;
  if (nodeSnapshotSha256) bootEnv.NODE_SNAPSHOT_SHA256 = nodeSnapshotSha256;

  const requirement = {
    owner_pubkey: hpKeys.publicKeyHex,
    contract_id: contractId,
    image: effectiveImage,
    config: {
      contract: {
        environment: bootEnv,
      },
    },
  };

  console.log("Submitting Evernode acquireLease transaction (waiting for host to pull image & start container)...");
  const result = await tenant.acquireLease(hostAddress, requirement, { timeout: acquireTimeout });
  const inst = result.instance;

  const gpTcpPort1 = Number(inst.gp_tcp_port);
  const gpTcpPort2 = gpTcpPort1 ? gpTcpPort1 + 1 : 0;
  const hostAddr = inst.domain || inst.ip;
  const publicSubdomainHost = derivePublicSubdomainHost(hostAddr, effectiveSubdomain);

  console.log("\nLease acquired!");
  console.log(`  Instance Name (URITokenID): ${inst.name}`);
  console.log(`  Host Address / Domain     : ${hostAddr}`);
  if (publicSubdomainHost) {
    console.log(`  Public HTTPS Hostname     : https://${publicSubdomainHost}`);
  }
  console.log(`  HotPocket User Port       : ${inst.user_port}`);
  console.log(`  HotPocket Peer Port       : ${inst.peer_port}`);
  console.log(`  GP TCP Port 1 (Gateway)   : ${gpTcpPort1}`);
  console.log(`  GP TCP Port 2 (${gpPort2Mode.toUpperCase()})       : ${gpTcpPort2}`);

  const directEndpoints = {
    health: `http://${hostAddr}:${gpTcpPort1}/health`,
    status: `http://${hostAddr}:${gpTcpPort1}/status`,
    metrics: `http://${hostAddr}:${gpTcpPort1}/metrics`,
    graphqlHttp: `http://${hostAddr}:${gpTcpPort1}/api/v4/graphql`,
    graphqlWs: `ws://${hostAddr}:${gpTcpPort1}/api/v4/graphql/ws`,
    rpcHttp: `http://${hostAddr}:${gpTcpPort1}/rpc`,
    rpcWs: gpPort2Mode === "rpc" ? `ws://${hostAddr}:${gpTcpPort2}` : `ws://${hostAddr}:${gpTcpPort1}/rpc`,
    hotpocketWs: `wss://${hostAddr}:${inst.user_port}`,
  };

  const publicEndpoints = publicSubdomainHost
    ? {
        health: `https://${publicSubdomainHost}/health`,
        status: `https://${publicSubdomainHost}/status`,
        metrics: `https://${publicSubdomainHost}/metrics`,
        graphqlHttp: `https://${publicSubdomainHost}/api/v4/graphql`,
        graphqlWs: `wss://${publicSubdomainHost}/api/v4/graphql/ws`,
        rpcHttp: `https://${publicSubdomainHost}/rpc`,
        rpcWs: `wss://${publicSubdomainHost}/rpc`,
        hotpocketWs: `wss://${hostAddr}:${inst.user_port}`,
      }
    : directEndpoints;

  const leaseRecord = {
    createdAt: new Date().toISOString(),
    evernodeNetwork,
    hostAddress,
    tenantAddress: tenantAddress || tenant.xahauAcc?.address || tenant.xrplAcc?.address || "",
    image: effectiveImage,
    subdomain: effectiveSubdomain || null,
    publicHostname: publicSubdomainHost || null,
    contractId,
    ownerPublicKey: hpKeys.publicKeyHex,
    ownerPrivateKey: hpKeys.privateKeyHex,
    instance: {
      name: inst.name,
      pubkey: inst.pubkey,
      domain: hostAddr,
      userPort: Number(inst.user_port),
      peerPort: Number(inst.peer_port),
      gpTcpPort1,
      gpTcpPort2,
      gpUdpPort1: Number(inst.gp_udp_port || 0),
    },
    expiryMoment: null,
    endpoints: publicEndpoints,
    directEndpoints,
  };

  // Persist lease + HotPocket owner keypair IMMEDIATELY before extend/configure so nothing can be lost
  if (leaseFile) {
    saveLeaseState(leaseFile, leaseRecord);
    console.log(`\nSaved lease state (0600) to: ${leaseFile}`);
  }

  // Optional initial lease extension if user requested > 1 moment
  // Note: TenantClient.extendLease(hostAddress, moments, instanceName) takes MOMENTS (not EVR)!
  if (initialExtraMoments > 0) {
    try {
      const hostInfo = await tenant.getHostInfo(hostAddress);
      const estEvr = Number((Number(hostInfo.leaseAmount) * initialExtraMoments).toFixed(8));
      console.log(`\nExtending initial lease by ${initialExtraMoments} additional moment(s) (~${estEvr} EVR)...`);
      const ext = await tenant.extendLease(hostAddress, initialExtraMoments, inst.name);
      leaseRecord.expiryMoment = Number(ext.expiryMoment);
      if (leaseFile) saveLeaseState(leaseFile, leaseRecord);
      console.log(`Lease extended. Expiry moment: ${leaseRecord.expiryMoment}`);
    } catch (err) {
      console.warn(
        "[WARN] Initial extendLease failed (your 1st moment is still active; use lease-renewer.mjs to extend):",
        err?.reason || err?.message || err
      );
    }
  }

  // Connect over HotPocket WebSocket to push assigned GP ports, rate limits, and off-chain secrets cleanly
  if (gpTcpPort1 > 0) {
    console.log(`\nConnecting to HotPocket control plane (${leaseRecord.endpoints.hotpocketWs}) to push runtime config...`);
    let hpc = null;
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        hpc = await connectHotPocket(leaseRecord.endpoints.hotpocketWs, hpKeys.keys, { timeoutMs: 10000 });
        break;
      } catch (err) {
        if (attempt === 6) throw err;
        console.log(`  Attempt ${attempt}/6 failed (${err.message}); retrying in 5s...`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }

    const runtimeConfig = {
      network: midnightNetwork,
      enable_node: enableNode,
      gp_tcp_port_1: gpTcpPort1,
      gp_tcp_port_2: gpTcpPort2,
      gp_port2_mode: gpPort2Mode,
      cors_origin: corsOrigin,
      rate_limit_rps: Number(rateLimitRps),
      rate_limit_burst: Number(rateLimitBurst),
      max_conns_per_ip: Number(maxConnsPerIp),
    };
    if (upstreamNodeUrl) runtimeConfig.upstream_node_url = upstreamNodeUrl;
    if (bootnodes) runtimeConfig.bootnodes = bootnodes;
    if (dbSyncUrl) runtimeConfig.db_sync_url = dbSyncUrl;
    if (blockfrostId) runtimeConfig.blockfrost_id = blockfrostId;
    if (rpcApiKey) runtimeConfig.rpc_api_key = rpcApiKey;
    if (metricsToken) runtimeConfig.metrics_token = metricsToken;

    const reply = await sendConsensusCommand(hpc, { cmd: "configure", config: runtimeConfig });
    console.log("HotPocket configure response:", JSON.stringify(reply));
    await hpc.close();
  }

  return leaseRecord;
}

async function runCli() {
  const { args } = parseArgs(process.argv.slice(2));

  if (args.help || args.h) {
    console.log(`Usage: node deploy-evernode.mjs --host <rHostAddr> --image <docker-image> [options]

Required (CLI, env, or --wallet-file):
  --host <r...>                  Evernode host Xahau address (or EVERNODE_HOST_ADDRESS)
  --image <repo/img:tag>         Public GHCR / Docker Hub image (or EVERNODE_IMAGE)
  --wallet-file <path>           Tenant wallet JSON (default: ./.evernode-mainnet-tenant.json if present)
  EV_TENANT_ADDRESS              Tenant Xahau wallet address (or --tenant-address)
  EV_TENANT_SECRET               Tenant Xahau wallet secret (or --tenant-secret)

Midnight options:
  --network <preprod|preview|mainnet|dev>  Midnight network (default: preview)
  --enable-node <true|false>               Run local midnight-node (default: true; set false for indexer-only)
  --upstream-node-url <ws://...>           External Midnight node WS URL when --enable-node=false
  --gp-port2-mode <rpc|p2p>                Use GP TCP port 2 for raw WS RPC or Midnight P2P (default: rpc)
  --bootnodes <multiaddrs>                 Comma/space-separated Midnight bootnodes
  --db-sync-url <postgres://...>           cardano-db-sync PostgreSQL URL
  --blockfrost-id <key>                    Blockfrost key for SPO indexer
  --snapshot-url <https://...>             Optional .tar.zst/.tar.gz SQLite snapshot for instant indexer sync
  --snapshot-sha256 <hex>                  Optional SHA-256 checksum for indexer snapshot
  --node-snapshot-url <https://...>        Optional .tar.zst/.tar.gz archive DB snapshot for midnight-node
  --node-snapshot-sha256 <hex>             Optional SHA-256 checksum for node snapshot

Production gateway & security options:
  --subdomain <name>                       evrPanel wildcard HTTPS subdomain (e.g. 'midnight' -> https://midnight.<host-domain>)
  --rpc-api-key <secret>                   Optional X-API-Key / Bearer guard on /api/* and /rpc
  --metrics-token <secret>                 Optional Bearer / X-API-Key guard on /metrics
  --cors-origin <origin>                   CORS Allow-Origin header (default: *)
  --rate-limit-rps <N>                     Per-IP requests/sec cap (default: 30; 0 disables)
  --rate-limit-burst <N>                   Per-IP burst cap (default: 60)
  --max-conns-per-ip <N>                   Per-IP concurrent connections cap (default: 40; 0 disables)

Evernode options:
  --evernode-network <mainnet|testnet|devnet>  Evernode network (default: mainnet)
  --moments <N>                                Initial lease moments (default: 1)
  --hp-private-key <hex>                       Reuse existing HotPocket owner private key
  --lease-file <path>                          Output lease file (default: ./.evernode-lease.json)
  --timeout <ms>                               Acquire timeout in ms (default: 240000)
`);
    process.exit(0);
  }

  const hostAddress = String(args.host || process.env.EVERNODE_HOST_ADDRESS || "").trim();
  const image = String(args.image || process.env.EVERNODE_IMAGE || "").trim();
  const creds = loadWalletCredentials({ args });
  const evernodeNetwork = String(args["evernode-network"] || process.env.EVERNODE_NETWORK || "mainnet").trim();
  const midnightNetwork = String(args.network || process.env.MIDNIGHT_NETWORK || "preview").trim().toLowerCase();
  const enableNode = String(args["enable-node"] ?? process.env.ENABLE_NODE ?? "true").toLowerCase() !== "false";
  const dbSyncUrl = String(args["db-sync-url"] || process.env.DB_SYNC_POSTGRES_CONNECTION_STRING || "").trim();
  const leaseFile = String(args["lease-file"] || DEFAULT_LEASE_FILE);

  if (!hostAddress || !image) {
    console.error("Missing required arguments: --host and --image.");
    console.error("Run `node deploy-evernode.mjs --help` for full usage.");
    process.exit(1);
  }

  if (enableNode && ["preprod", "preview", "mainnet"].includes(midnightNetwork) && !dbSyncUrl) {
    console.warn(
      `[WARN] MIDNIGHT_NETWORK=${midnightNetwork} with ENABLE_NODE=true requires DB_SYNC_POSTGRES_CONNECTION_STRING.`
    );
    console.warn("       You can still deploy now and push `db_sync_url` later via `node control-cli.mjs configure`.");
  }

  const { evernode, xrplApi } = await initEvernodeNetwork(
    evernodeNetwork,
    args.rippled || process.env.EVERNODE_RIPPLED_SERVER
  );

  try {
    const tenant = new evernode.TenantClient(creds.address, creds.secret);
    await tenant.connect();
    await tenant.prepareAccount();

    const leaseRecord = await deployReplica({
      evernode,
      tenant,
      tenantAddress: creds.address,
      hostAddress,
      image,
      subdomain: String(args.subdomain || process.env.EVRPANEL_SUBDOMAIN || "").trim(),
      evernodeNetwork,
      midnightNetwork,
      enableNode,
      upstreamNodeUrl: String(args["upstream-node-url"] || process.env.UPSTREAM_NODE_URL || "").trim(),
      gpPort2Mode: String(args["gp-port2-mode"] || process.env.GP_PORT2_MODE || "rpc").trim().toLowerCase(),
      bootnodes: String(args.bootnodes || process.env.MIDNIGHT_BOOTNODES || "").trim(),
      dbSyncUrl,
      blockfrostId: String(args["blockfrost-id"] || process.env.BLOCKFROST_ID || "").trim(),
      rpcApiKey: String(args["rpc-api-key"] || process.env.RPC_API_KEY || "").trim(),
      metricsToken: String(args["metrics-token"] || process.env.METRICS_TOKEN || "").trim(),
      corsOrigin: String(args["cors-origin"] || process.env.CORS_ORIGIN || "*").trim(),
      rateLimitRps: Number(args["rate-limit-rps"] ?? process.env.RATE_LIMIT_RPS ?? 30),
      rateLimitBurst: Number(args["rate-limit-burst"] ?? process.env.RATE_LIMIT_BURST ?? 60),
      maxConnsPerIp: Number(args["max-conns-per-ip"] ?? process.env.MAX_CONNS_PER_IP ?? 40),
      snapshotUrl: String(args["snapshot-url"] || process.env.INDEXER_SNAPSHOT_URL || "").trim(),
      snapshotSha256: String(args["snapshot-sha256"] || process.env.INDEXER_SNAPSHOT_SHA256 || "").trim(),
      nodeSnapshotUrl: String(args["node-snapshot-url"] || process.env.NODE_SNAPSHOT_URL || "").trim(),
      nodeSnapshotSha256: String(args["node-snapshot-sha256"] || process.env.NODE_SNAPSHOT_SHA256 || "").trim(),
      hpPrivateKey: String(args["hp-private-key"] || process.env.EV_USER_PRIVATE_KEY || "").trim(),
      leaseFile,
      moments: Number(args.moments || 1),
      acquireTimeout: Number(args.timeout || 240000),
    });

    console.log("\n=== Midnight Evernode Endpoints ===");
    for (const [k, v] of Object.entries(leaseRecord.endpoints)) {
      console.log(`  ${k.padEnd(14)}: ${v}`);
    }
    console.log("\nNext steps:");
    console.log(`  • Check live status : node evernode-cli/control-cli.mjs status --lease-file "${leaseFile}"`);
    console.log(`  • Tail live logs    : node evernode-cli/control-cli.mjs logs --lease-file "${leaseFile}"`);
    console.log(`  • Auto-renew lease  : node evernode-cli/lease-renewer.mjs --lease-file "${leaseFile}" --daemon`);

    await tenant.disconnect();
  } finally {
    await xrplApi.disconnect();
  }
  process.exit(0);
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  runCli().catch((err) => {
    console.error("[deploy-evernode] Fatal error:", err?.message || err);
    process.exit(1);
  });
}
