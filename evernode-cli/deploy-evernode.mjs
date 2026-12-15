#!/usr/bin/env node
/**
 * Deploy the Midnight RPC + Indexer container onto an Evernode host.
 *
 * Workflow:
 *   1. Acquires a lease on the target Evernode host with your custom Docker image.
 *      (Keeps secrets OFF-CHAIN — only non-sensitive boot params go in acquireLease.)
 *   2. Saves the lease metadata + HotPocket owner keypair to `.evernode-lease.json` (0600).
 *   3. Connects directly to the instance's HotPocket WebSocket (`wss://<domain>:<user_port>`)
 *      and pushes the exact Evernode-assigned `gp_tcp_port_1`, `gp_tcp_port_2`, network
 *      settings, and secrets (`db_sync_url`, `blockfrost_id`, `rpc_api_key`).
 *   4. Polls `http://<domain>:<gp_tcp_port>/health` until live and prints your endpoints.
 */

import crypto from "node:crypto";
import {
  DEFAULT_LEASE_FILE,
  connectHotPocket,
  initEvernodeNetwork,
  loadOrCreateHotPocketKeys,
  parseArgs,
  saveLeaseState,
  sendConsensusCommand,
} from "./lib/evernode.mjs";

const { args } = parseArgs(process.argv.slice(2));

if (args.help || args.h) {
  console.log(`Usage: node deploy-evernode.mjs --host <rHostAddr> --image <docker-image> [options]

Required (CLI or env):
  --host <r...>                  Evernode host Xahau address (or EVERNODE_HOST_ADDRESS)
  --image <repo/img:tag>         Public Docker Hub / OCI image pushed via build-image.sh (or EVERNODE_IMAGE)
  EV_TENANT_ADDRESS              Tenant Xahau wallet address (or --tenant-address)
  EV_TENANT_SECRET               Tenant Xahau wallet secret (or --tenant-secret)

Midnight options:
  --network <preprod|preview|mainnet|dev>  Midnight network (default: preprod)
  --enable-node <true|false>               Run local midnight-node (default: true; set false for indexer-only)
  --upstream-node-url <ws://...>           External Midnight node WS URL when --enable-node=false
  --gp-port2-mode <rpc|p2p>                Use GP TCP port 2 for raw WS RPC or Midnight P2P (default: rpc)
  --bootnodes <multiaddrs>                 Comma/space-separated Midnight bootnodes
  --db-sync-url <postgres://...>           cardano-db-sync PostgreSQL URL (or env DB_SYNC_POSTGRES_CONNECTION_STRING)
  --blockfrost-id <key>                    Blockfrost key for SPO indexer (or env BLOCKFROST_ID)
  --rpc-api-key <secret>                   Optional X-API-Key guard on Nginx gateway (or env RPC_API_KEY)

Evernode options:
  --evernode-network <mainnet|testnet|devnet>  Evernode network (default: mainnet)
  --moments <N>                                Initial lease moments (default: 1; use lease-renewer.mjs to extend)
  --hp-private-key <hex>                       Reuse existing HotPocket owner private key
  --lease-file <path>                          Output lease file (default: ./.evernode-lease.json)
  --timeout <ms>                               Acquire timeout in ms (default: 240000)
`);
  process.exit(0);
}

const hostAddress = String(args.host || process.env.EVERNODE_HOST_ADDRESS || "").trim();
const image = String(args.image || process.env.EVERNODE_IMAGE || "").trim();
const tenantAddress = String(args["tenant-address"] || process.env.EV_TENANT_ADDRESS || "").trim();
const tenantSecret = String(args["tenant-secret"] || process.env.EV_TENANT_SECRET || "").trim();
const evernodeNetwork = String(args["evernode-network"] || process.env.EVERNODE_NETWORK || "mainnet").trim();
const midnightNetwork = String(args.network || process.env.MIDNIGHT_NETWORK || "preprod").trim().toLowerCase();
const enableNode = String(args["enable-node"] ?? process.env.ENABLE_NODE ?? "true").toLowerCase() !== "false";
const upstreamNodeUrl = String(args["upstream-node-url"] || process.env.UPSTREAM_NODE_URL || "").trim();
const gpPort2Mode = String(args["gp-port2-mode"] || process.env.GP_PORT2_MODE || "rpc").trim().toLowerCase();
const bootnodes = String(args.bootnodes || process.env.MIDNIGHT_BOOTNODES || "").trim();
const dbSyncUrl = String(args["db-sync-url"] || process.env.DB_SYNC_POSTGRES_CONNECTION_STRING || "").trim();
const blockfrostId = String(args["blockfrost-id"] || process.env.BLOCKFROST_ID || "").trim();
const rpcApiKey = String(args["rpc-api-key"] || process.env.RPC_API_KEY || "").trim();
const leaseFile = String(args["lease-file"] || DEFAULT_LEASE_FILE);
const acquireTimeout = Number(args.timeout || 240000);
const initialExtraMoments = Math.max(0, Number(args.moments || 1) - 1);

if (!hostAddress || !image || !tenantAddress || !tenantSecret) {
  console.error("Missing required arguments: --host, --image, EV_TENANT_ADDRESS, EV_TENANT_SECRET.");
  console.error("Run `node deploy-evernode.mjs --help` for full usage.");
  process.exit(1);
}

if (enableNode && ["preprod", "preview", "mainnet"].includes(midnightNetwork) && !dbSyncUrl) {
  console.warn(
    `[WARN] MIDNIGHT_NETWORK=${midnightNetwork} with ENABLE_NODE=true requires DB_SYNC_POSTGRES_CONNECTION_STRING.`
  );
  console.warn("       You can still deploy now and push `db_sync_url` later via `node control-cli.mjs configure`.");
}

const contractId = crypto.randomUUID();
const hpKeys = await loadOrCreateHotPocketKeys(args["hp-private-key"] || process.env.EV_USER_PRIVATE_KEY || "");

console.log(`Evernode network : ${evernodeNetwork}`);
console.log(`Target host      : ${hostAddress}`);
console.log(`Docker image     : ${image}`);
console.log(`Midnight network : ${midnightNetwork} (enableNode=${enableNode}, gpPort2Mode=${gpPort2Mode})`);
console.log(`Contract UUID    : ${contractId}`);
console.log(`Owner pubkey     : ${hpKeys.publicKeyHex}\n`);

const { evernode, xrplApi } = await initEvernodeNetwork(evernodeNetwork, args.rippled || process.env.EVERNODE_RIPPLED_SERVER);

try {
  const tenant = new evernode.TenantClient(tenantAddress, tenantSecret);
  await tenant.connect();
  await tenant.prepareAccount();

  // Keep acquireLease config minimal to respect Xahau memo size limits and keep all secrets off-chain.
  const requirement = {
    owner_pubkey: hpKeys.publicKeyHex,
    contract_id: contractId,
    image,
    config: {
      contract: {
        environment: {
          MIDNIGHT_NETWORK: midnightNetwork,
          ENABLE_NODE: String(enableNode),
          GP_PORT2_MODE: gpPort2Mode,
          AUTO_WIRE_CONTROL_CONTRACT: "true",
        },
      },
    },
  };

  console.log("Submitting Evernode acquireLease transaction (waiting for host to pull image & start container)...");
  const result = await tenant.acquireLease(hostAddress, requirement, { timeout: acquireTimeout });
  const inst = result.instance;

  const gpTcpPort1 = Number(inst.gp_tcp_port);
  const gpTcpPort2 = gpTcpPort1 ? gpTcpPort1 + 1 : 0;
  const hostAddr = inst.domain || inst.ip;

  console.log("\nLease acquired!");
  console.log(`  Instance Name (URITokenID): ${inst.name}`);
  console.log(`  Host Address / Domain     : ${hostAddr}`);
  console.log(`  HotPocket User Port       : ${inst.user_port}`);
  console.log(`  HotPocket Peer Port       : ${inst.peer_port}`);
  console.log(`  GP TCP Port 1 (Gateway)   : ${gpTcpPort1}`);
  console.log(`  GP TCP Port 2 (${gpPort2Mode.toUpperCase()})       : ${gpTcpPort2}`);

  const leaseRecord = {
    createdAt: new Date().toISOString(),
    evernodeNetwork,
    hostAddress,
    tenantAddress,
    image,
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
    endpoints: {
      health: `http://${hostAddr}:${gpTcpPort1}/health`,
      status: `http://${hostAddr}:${gpTcpPort1}/status`,
      graphqlHttp: `http://${hostAddr}:${gpTcpPort1}/api/v4/graphql`,
      graphqlWs: `ws://${hostAddr}:${gpTcpPort1}/api/v4/graphql/ws`,
      rpcHttp: `http://${hostAddr}:${gpTcpPort1}/rpc`,
      rpcWs: gpPort2Mode === "rpc" ? `ws://${hostAddr}:${gpTcpPort2}` : `ws://${hostAddr}:${gpTcpPort1}/rpc`,
      hotpocketWs: `wss://${hostAddr}:${inst.user_port}`,
    },
  };

  // Persist lease + HotPocket owner keypair IMMEDIATELY before extend/configure so nothing can be lost
  saveLeaseState(leaseFile, leaseRecord);
  console.log(`\nSaved lease state (0600) to: ${leaseFile}`);

  // Optional initial lease extension if user requested > 1 moment
  // Note: TenantClient.extendLease(hostAddress, moments, instanceName) takes MOMENTS (not EVR)!
  if (initialExtraMoments > 0) {
    try {
      const hostInfo = await tenant.getHostInfo(hostAddress);
      const estEvr = Number((Number(hostInfo.leaseAmount) * initialExtraMoments).toFixed(8));
      console.log(`\nExtending initial lease by ${initialExtraMoments} additional moment(s) (~${estEvr} EVR)...`);
      const ext = await tenant.extendLease(hostAddress, initialExtraMoments, inst.name);
      leaseRecord.expiryMoment = Number(ext.expiryMoment);
      saveLeaseState(leaseFile, leaseRecord);
      console.log(`Lease extended. Expiry moment: ${leaseRecord.expiryMoment}`);
    } catch (err) {
      console.warn("[WARN] Initial extendLease failed (your 1st moment is still active; use lease-renewer.mjs to extend):", err?.reason || err?.message || err);
    }
  }

  // Connect over HotPocket WebSocket to push assigned GP ports + off-chain secrets cleanly
  if (gpTcpPort1 > 0) {
    console.log(`\nConnecting to HotPocket control plane (${leaseRecord.endpoints.hotpocketWs}) to bind GP ports...`);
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
    };
    if (upstreamNodeUrl) runtimeConfig.upstream_node_url = upstreamNodeUrl;
    if (bootnodes) runtimeConfig.bootnodes = bootnodes;
    if (dbSyncUrl) runtimeConfig.db_sync_url = dbSyncUrl;
    if (blockfrostId) runtimeConfig.blockfrost_id = blockfrostId;
    if (rpcApiKey) runtimeConfig.rpc_api_key = rpcApiKey;

    const reply = await sendConsensusCommand(hpc, { cmd: "configure", config: runtimeConfig });
    console.log("HotPocket configure response:", JSON.stringify(reply));
    await hpc.close();
  }

  console.log("\n=== Midnight Evernode Endpoints ===");
  for (const [k, v] of Object.entries(leaseRecord.endpoints)) {
    console.log(`  ${k.padEnd(14)}: ${v}`);
  }
  console.log("\nNext steps:");
  console.log(`  • Check live status : node control-cli.mjs status --lease-file "${leaseFile}"`);
  console.log(`  • Auto-renew lease  : node lease-renewer.mjs --lease-file "${leaseFile}" --daemon`);

  await tenant.disconnect();
} finally {
  await xrplApi.disconnect();
}
process.exit(0);
