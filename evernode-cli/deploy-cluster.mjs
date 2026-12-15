#!/usr/bin/env node
/**
 * Multi-Host High-Availability (HA) Cluster Deployer for Midnight RPC + Indexer on Evernode.
 *
 * Discovers N distinct Evernode Mainnet hosts (distinct domains/providers, Sashimono >= 1.0.1
 * for native GHCR pulls, open lease offers, high reputation), verifies Xahau XAH reserve
 * headroom and EVR balance BEFORE acquiring, deploys N Midnight replicas, saves
 * `.evernode-cluster.json` (0600), and outputs the `UPSTREAM_ORIGINS` list for
 * `cloudflare-failover-worker/`.
 */

import dns from "node:dns/promises";
import path from "node:path";
import { deployReplica } from "./deploy-evernode.mjs";
import {
  DEFAULT_CLUSTER_FILE,
  PROFILE_SPECS,
  compareSemver,
  computePerInstanceSpecs,
  initEvernodeNetwork,
  loadWalletCredentials,
  parseArgs,
  saveClusterState,
} from "./lib/evernode.mjs";

const { args } = parseArgs(process.argv.slice(2));

if (args.help || args.h) {
  console.log(`Usage: node deploy-cluster.mjs --image <ghcr.io/...> [options]

Cluster options:
  --replicas <N>                 Number of independent Evernode replicas (default: 2)
  --hosts <rAddr1,rAddr2,...>    Explicit comma-separated Evernode host addresses (skips auto-discovery)
  --profile <indexer-only|dev|preprod|preview|mainnet>
                                 Hardware profile for host discovery (default: indexer-only)
  --min-rep <0-255>              Minimum host reputation (default: 200)
  --max-fee <EVR>                Maximum lease fee per moment in EVR (default: 0.05)
  --min-sashimono <semver>       Minimum Sashimono version (default: 1.0.1 for GHCR support)
  --cluster-file <path>          Output cluster manifest (default: ./.evernode-cluster.json)
  --dry-run                      Discover hosts and check XAH/EVR reserves without deploying

Midnight & Evernode options:
  --image <repo/img:tag>         Public GHCR / Docker Hub image (required unless --dry-run)
  --wallet-file <path>           Tenant wallet JSON (default: ./.evernode-mainnet-tenant.json)
  --evernode-network <mainnet|testnet>  Evernode network (default: mainnet)
  --network <preview|preprod|mainnet|dev> Midnight network (default: preview)
  --enable-node <true|false>     Run local midnight-node (default: false for HA indexer cluster)
  --upstream-node-url <wss://...> External Midnight node WS URL (default: wss://rpc.preview.midnight.network)
  --subdomain-prefix <name>      evrPanel subdomain prefix (assigns <prefix>-1, <prefix>-2, ...)
  --moments <N>                  Initial lease moments per replica (default: 12)
  --rpc-api-key <secret>         Optional shared API key across all replicas
  --metrics-token <secret>       Optional shared Prometheus /metrics token
  --snapshot-url <https://...>   Optional SQLite snapshot URL for instant replica sync
  --snapshot-sha256 <hex>        Optional SHA-256 checksum for snapshot
`);
  process.exit(0);
}

const replicas = Math.max(1, Number(args.replicas || 2));
const explicitHosts = args.hosts
  ? String(args.hosts)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  : [];
const profileName = String(args.profile || "indexer-only").toLowerCase();
const profile = PROFILE_SPECS[profileName] || PROFILE_SPECS["indexer-only"];
const minRep = Number(args["min-rep"] ?? 200);
const maxFee = Number(args["max-fee"] ?? 0.05);
const minSashimono = String(args["min-sashimono"] || "1.0.1");
const clusterFile = path.resolve(String(args["cluster-file"] || DEFAULT_CLUSTER_FILE));
const dryRun = Boolean(args["dry-run"]);
const image = String(args.image || process.env.EVERNODE_IMAGE || "").trim();
const evernodeNetwork = String(args["evernode-network"] || process.env.EVERNODE_NETWORK || "mainnet").trim();
const midnightNetwork = String(args.network || process.env.MIDNIGHT_NETWORK || "preview").trim().toLowerCase();
const enableNode = String(args["enable-node"] ?? "false").toLowerCase() !== "false";
const upstreamNodeUrl = String(
  args["upstream-node-url"] ||
    process.env.UPSTREAM_NODE_URL ||
    (midnightNetwork === "preview" ? "wss://rpc.preview.midnight.network" : "")
).trim();
const subdomainPrefix = String(args["subdomain-prefix"] || "").trim();
const moments = Math.max(1, Number(args.moments || 12));

if (!dryRun && !image) {
  console.error("Missing required --image argument (or set EVERNODE_IMAGE).");
  process.exit(1);
}

const creds = loadWalletCredentials({ args, allowMissingSecret: dryRun });

async function resolveHostIp(domain) {
  if (!domain) return "";
  try {
    const res = await dns.lookup(domain);
    return res.address || "";
  } catch {
    return "";
  }
}

const { evernode, xrplApi } = await initEvernodeNetwork(
  evernodeNetwork,
  args.rippled || process.env.EVERNODE_RIPPLED_SERVER
);

try {
  const tenant = new evernode.TenantClient(creds.address, creds.secret || "sEdPlaceholderSecretForDryRun");
  await tenant.connect();

  // Check tenant XAH reserve headroom and EVR balance before acquiring leases
  const accInfo = await xrplApi.getAccountInfo(creds.address);
  const xahBalance = Number(accInfo.Balance || 0) / 1_000_000;
  const currentOwnerCount = Number(accInfo.OwnerCount || 0);
  const evrBalance = Number(await tenant.getEVRBalance());

  let selectedHosts = [];

  if (explicitHosts.length > 0) {
    for (const addr of explicitHosts) {
      const info = await tenant.getHostInfo(addr);
      if (!info || !info.active) {
        throw new Error(`Explicit host ${addr} is not active on Evernode ${evernodeNetwork}.`);
      }
      const specs = computePerInstanceSpecs(info);
      selectedHosts.push({
        address: addr,
        domain: info.domain || "",
        version: info.version || "?",
        ...specs,
      });
    }
  } else {
    console.log(
      `Discovering ${replicas} distinct Sashimono >= ${minSashimono} hosts on Evernode ${evernodeNetwork} (profile=${profileName}, rep>=${minRep}, fee<=${maxFee} EVR)...`
    );
    const registry = await evernode.HookClientFactory.create(evernode.HookTypes.registry);
    await registry.connect();
    const allHosts = await registry.getAllHostsFromLedger(false);
    await registry.disconnect();

    const candidates = allHosts
      .filter((h) => h.active && compareSemver(h.version, minSashimono) >= 0)
      .map((h) => ({
        address: h.address,
        version: h.version || "0.0.0",
        country: h.countryCode || "--",
        ...computePerInstanceSpecs(h),
      }))
      .filter(
        (h) =>
          h.availableSlots > 0 &&
          h.reputation >= minRep &&
          h.leaseAmountEvr <= maxFee &&
          h.ramPerInstanceMb >= profile.minRamMb &&
          h.diskPerInstanceMb >= profile.minDiskMb
      )
      .sort(
        (a, b) =>
          b.reputation - a.reputation ||
          a.leaseAmountEvr - b.leaseAmountEvr ||
          b.ramPerInstanceMb - a.ramPerInstanceMb
      );

    const seenIps = new Set();
    for (const cand of candidates) {
      if (selectedHosts.length >= replicas) break;
      const hostClient = new evernode.HostClient(cand.address);
      try {
        await hostClient.connect();
        const hostInfo = await tenant.getHostInfo(cand.address);
        const offers = await hostClient.getLeaseOffers();
        const domain = hostInfo?.domain || "";
        if (!domain || !offers || offers.length === 0) continue;
        const ip = await resolveHostIp(domain);
        if (!ip || seenIps.has(ip)) continue;
        seenIps.add(ip);
        selectedHosts.push({
          ...cand,
          domain,
          ip,
          openOffers: offers.length,
        });
      } catch {
        // skip unreachable or invalid host entries
      } finally {
        try {
          await hostClient.disconnect();
        } catch {
          // ignore
        }
      }
    }
  }

  const targetCount = selectedHosts.length;
  const requiredXahReserve = 1.0 + 0.2 * (currentOwnerCount + targetCount) + 0.05;
  const totalEstEvr = selectedHosts.reduce((sum, h) => sum + h.leaseAmountEvr * moments, 0);

  console.log(`\nSelected ${targetCount} distinct host(s):`);
  for (let i = 0; i < selectedHosts.length; i++) {
    const h = selectedHosts[i];
    console.log(
      `  [${i + 1}] ${h.address} | ${h.domain} (${h.ip || "explicit"}) | v${h.version} | ${(h.ramPerInstanceMb / 1024).toFixed(1)} GB RAM | ${(h.diskPerInstanceMb / 1024).toFixed(1)} GB disk | rep=${h.reputation} | ${h.leaseAmountEvr} EVR/mo`
    );
  }
  console.log(
    `\nWallet ${creds.address}: ${xahBalance.toFixed(4)} XAH (OwnerCount=${currentOwnerCount}, needs >= ${requiredXahReserve.toFixed(2)} XAH for ${targetCount} replica(s)), ${evrBalance.toFixed(4)} EVR (est. ${totalEstEvr.toFixed(4)} EVR for ${moments} moments each).`
  );

  if (targetCount < (explicitHosts.length || replicas)) {
    throw new Error(
      `Only found ${targetCount} qualifying distinct hosts (wanted ${explicitHosts.length || replicas}). Try relaxing --min-rep, --max-fee, or --profile.`
    );
  }

  if (dryRun) {
    console.log("\n[DRY RUN] Pre-flight cluster plan complete. No leases acquired.");
    await tenant.disconnect();
    process.exit(0);
  }

  if (xahBalance < requiredXahReserve) {
    throw new Error(
      `Insufficient XAH reserve: wallet has ${xahBalance.toFixed(4)} XAH, but ${targetCount} replica(s) require >= ${requiredXahReserve.toFixed(2)} XAH (each Evernode lease locks 0.2 XAH reserve). Fund ${creds.address} with at least ${(requiredXahReserve - xahBalance + 0.2).toFixed(2)} more XAH.`
    );
  }

  if (evrBalance < totalEstEvr) {
    throw new Error(
      `Insufficient EVR: wallet has ${evrBalance.toFixed(4)} EVR, but ${targetCount} replica(s) x ${moments} moments require ~${totalEstEvr.toFixed(4)} EVR.`
    );
  }

  await tenant.prepareAccount();

  const deployedReplicas = [];
  for (let i = 0; i < selectedHosts.length; i++) {
    const host = selectedHosts[i];
    const replicaIdx = i + 1;
    const sub = subdomainPrefix ? `${subdomainPrefix}-${replicaIdx}` : "";
    const perReplicaLeaseFile = path.resolve(
      path.dirname(clusterFile),
      `.evernode-lease-replica-${replicaIdx}.json`
    );

    console.log(`\n========== Deploying Replica ${replicaIdx}/${selectedHosts.length} on ${host.domain} ==========`);
    const lease = await deployReplica({
      evernode,
      tenant,
      tenantAddress: creds.address,
      hostAddress: host.address,
      image,
      subdomain: sub,
      evernodeNetwork,
      midnightNetwork,
      enableNode,
      upstreamNodeUrl,
      rpcApiKey: String(args["rpc-api-key"] || process.env.RPC_API_KEY || "").trim(),
      metricsToken: String(args["metrics-token"] || process.env.METRICS_TOKEN || "").trim(),
      snapshotUrl: String(args["snapshot-url"] || process.env.INDEXER_SNAPSHOT_URL || "").trim(),
      snapshotSha256: String(args["snapshot-sha256"] || process.env.INDEXER_SNAPSHOT_SHA256 || "").trim(),
      leaseFile: perReplicaLeaseFile,
      moments,
    });
    lease.leaseFile = perReplicaLeaseFile;
    deployedReplicas.push(lease);
  }

  const upstreamOrigins = deployedReplicas.map((r) => {
    const u = new URL(r.endpoints.health);
    return u.origin;
  });

  const clusterRecord = {
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    evernodeNetwork,
    midnightNetwork,
    tenantAddress: creds.address,
    upstreamOrigins,
    replicas: deployedReplicas,
  };

  saveClusterState(clusterFile, clusterRecord);
  console.log(`\nSaved HA cluster manifest (0600) to: ${clusterFile}`);
  console.log("\n=== Cloudflare Failover Worker UPSTREAM_ORIGINS ===");
  console.log(upstreamOrigins.join(","));
  console.log("\nNext steps:");
  console.log(`  1. Set UPSTREAM_ORIGINS in cloudflare-failover-worker/wrangler.jsonc and run \`npx wrangler deploy\`.`);
  console.log(`  2. Auto-renew all replicas: ./scripts/install-renewer-service.sh --cluster-file "${clusterFile}"`);

  await tenant.disconnect();
} finally {
  await xrplApi.disconnect();
}
process.exit(0);
