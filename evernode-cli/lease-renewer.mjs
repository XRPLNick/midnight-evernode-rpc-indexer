#!/usr/bin/env node
/**
 * Autonomous Evernode Lease Renewer (stateless cloud `--on-chain`, single-instance, or HA cluster).
 *
 * Modes:
 *   1. `--on-chain` (recommended for GitHub Actions / cloud cron):
 *      Stateless! Discovers every active Evernode lease URIToken owned by EV_TENANT_ADDRESS
 *      directly from the Xahau ledger, reconstructs each lease's exact on-chain `expiryMoment`
 *      from `evnExtendLease` + `evnExtendSuccess` HookParameters, and extends any lease with
 *      `remaining <= --threshold-moments`. Requires ZERO local files or state!
 *   2. `--lease-file <path>` (single local lease file)
 *   3. `--cluster-file <path>` (multi-host HA cluster manifest)
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_CLUSTER_FILE,
  DEFAULT_LEASE_FILE,
  extractOnChainExpiryMap,
  filterTargetsByHosts,
  initEvernodeNetwork,
  loadClusterState,
  loadLeaseState,
  loadWalletCredentials,
  parseArgs,
  saveClusterState,
  saveLeaseState,
} from "./lib/evernode.mjs";

const { args } = parseArgs(process.argv.slice(2));

if (args.help || args.h) {
  console.log(`Usage: node lease-renewer.mjs [options]

Mode options:
  --on-chain                   Stateless cloud mode: auto-discover all active leases & expiry moments on Xahau
  --lease-file <path>          Single-instance lease JSON (default: ./.evernode-lease.json)
  --cluster-file <path>        Multi-host cluster JSON (renews ALL replicas)
  --evernode-network <net>     Evernode network for --on-chain mode (default: mainnet)
  --hosts <rAddr1,rAddr2>      Optional comma-separated host allowlist for --on-chain mode (or EV_RENEW_HOSTS)

Renewal options:
  --wallet-file <path>         Tenant wallet JSON (default: ./.evernode-mainnet-tenant.json if present)
  --moments <N>                Number of Evernode moments to add per extension (default: 12)
  --threshold-moments <N>      Renew only when <= N moments remain (default: 4 in --on-chain, 3 in --daemon)
  --enforce-threshold          Respect --threshold-moments even in one-shot mode (auto-on for --on-chain & --daemon)
  --interval-sec <seconds>     Polling interval in --daemon mode (default: 900)
  --daemon                     Keep running locally and poll every --interval-sec
  --dry-run                    Check expiry and calculate EVR cost without submitting tx

Environment:
  EV_TENANT_ADDRESS            Tenant Xahau wallet address
  EV_TENANT_SECRET             Tenant Xahau wallet secret (required unless --dry-run)
`);
  process.exit(0);
}

const onChainMode = Boolean(args["on-chain"]);
const useCluster = Boolean(args["cluster-file"]);
const clusterFile = useCluster ? path.resolve(String(args["cluster-file"])) : DEFAULT_CLUSTER_FILE;
const leaseFile = path.resolve(String(args["lease-file"] || DEFAULT_LEASE_FILE));
const evernodeNetworkArg = String(args["evernode-network"] || process.env.EVERNODE_NETWORK || "mainnet").trim();
const hostsFilter = String(args.hosts || process.env.EV_RENEW_HOSTS || "").trim();
const extendMoments = Math.max(1, Number(args.moments || 12));
const thresholdMoments = Math.max(1, Number(args["threshold-moments"] || (onChainMode ? 4 : 3)));
const intervalSec = Math.max(60, Number(args["interval-sec"] || 900));
const daemon = Boolean(args.daemon);
const enforceThreshold = Boolean(args["enforce-threshold"] || daemon || onChainMode);
const dryRun = Boolean(args["dry-run"]);

function loadFileTargets() {
  if (useCluster) {
    const cluster = loadClusterState(clusterFile);
    return {
      mode: "cluster",
      network: cluster.evernodeNetwork || evernodeNetworkArg,
      cluster,
      entries: (cluster.replicas || []).map((r, idx) => ({
        label: r.publicHostname || r.instance?.domain || `replica-${idx + 1}`,
        lease: r,
        individualLeaseFile: r.leaseFile || null,
      })),
    };
  }
  const lease = loadLeaseState(leaseFile);
  return {
    mode: "single",
    network: lease.evernodeNetwork || evernodeNetworkArg,
    cluster: null,
    entries: [
      {
        label: lease.publicHostname || lease.instance?.domain || lease.hostAddress,
        lease,
        individualLeaseFile: leaseFile,
      },
    ],
  };
}

let initialTenantAddr = "";
let initialNetwork = evernodeNetworkArg;
if (!onChainMode) {
  const initTargets = loadFileTargets();
  initialTenantAddr = initTargets.entries[0]?.lease?.tenantAddress || "";
  initialNetwork = initTargets.network;
}

const creds = loadWalletCredentials({
  args: {
    ...args,
    "tenant-address": args["tenant-address"] || process.env.EV_TENANT_ADDRESS || initialTenantAddr,
  },
  allowMissingSecret: dryRun,
});

let evernode = null;
let xrplApi = null;

async function ensureConnected(network) {
  if (xrplApi && xrplApi.isConnected?.()) return;
  if (xrplApi) {
    try {
      await xrplApi.disconnect();
    } catch {
      // ignore
    }
  }
  const init = await initEvernodeNetwork(network, args.rippled || process.env.EVERNODE_RIPPLED_SERVER);
  evernode = init.evernode;
  xrplApi = init.xrplApi;
}

async function discoverOnChainTargets(tenant) {
  const uriTokens = await tenant.xrplAcc.getURITokens();
  if (!uriTokens || uriTokens.length === 0) {
    return { mode: "on-chain", network: initialNetwork, cluster: null, entries: [] };
  }

  // Fetch recent account_tx history to reconstruct exact expiryMoment per URITokenID
  const txs = await xrplApi.getAccountTrx(creds.address);
  const expiryMap = extractOnChainExpiryMap(txs);

  const entries = [];
  for (const tok of uriTokens) {
    const uriTokenId = String(tok.index || "").toUpperCase();
    const hostAddress = String(tok.Issuer || "").trim();
    if (!uriTokenId || !hostAddress) continue;

    // Verify issuer is an active Evernode host (ignores any unrelated Xahau URITokens)
    let hostInfo = null;
    try {
      hostInfo = await tenant.getHostInfo(hostAddress);
    } catch {
      continue;
    }
    if (!hostInfo) continue;

    const expiryMoment = expiryMap.has(uriTokenId) ? expiryMap.get(uriTokenId) : null;
    entries.push({
      label: hostInfo.domain || hostAddress,
      lease: {
        hostAddress,
        tenantAddress: creds.address,
        expiryMoment,
        instance: { name: uriTokenId, domain: hostInfo.domain || hostAddress },
      },
      individualLeaseFile: null,
    });
  }

  const filtered = filterTargetsByHosts(entries, hostsFilter);
  return { mode: "on-chain", network: initialNetwork, cluster: null, entries: filtered };
}

async function checkAndRenewAll() {
  const network = onChainMode ? initialNetwork : loadFileTargets().network;
  await ensureConnected(network);

  const tenant = new evernode.TenantClient(creds.address, creds.secret || "sEdPlaceholderSecretForDryRun");
  await tenant.connect();

  try {
    const targets = onChainMode ? await discoverOnChainTargets(tenant) : loadFileTargets();
    if (targets.entries.length === 0) {
      console.log(`[${new Date().toISOString()}] No active Evernode leases found for ${creds.address}. Nothing to renew.`);
      return;
    }

    const currentMoment = Number(await tenant.getMoment());
    let evrBalance = null;
    try {
      evrBalance = Number(await tenant.getEVRBalance());
    } catch {
      // non-fatal
    }

    let clusterDirty = false;
    let hadError = false;

    for (const entry of targets.entries) {
      const lease = entry.lease;
      try {
        const hostInfo = await tenant.getHostInfo(lease.hostAddress);
        if (!hostInfo || !hostInfo.active) {
          console.error(`[${new Date().toISOString()}] [WARN] Host ${lease.hostAddress} (${entry.label}) is inactive!`);
          continue;
        }

        const leaseFeePerMoment = Number(hostInfo.leaseAmount);
        const totalEvr = Number((leaseFeePerMoment * extendMoments).toFixed(8));
        const remaining =
          lease.expiryMoment !== null && lease.expiryMoment !== undefined
            ? Number(lease.expiryMoment) - currentMoment
            : null;

        console.log(
          `[${new Date().toISOString()}] [${entry.label}] Instance=${lease.instance.name.slice(0, 12)}... | Moment=${currentMoment} | Expiry=${lease.expiryMoment ?? "unextended"} | Remaining=${remaining ?? "unknown"} | Rate=${leaseFeePerMoment} EVR/mo | WalletEVR=${evrBalance !== null ? evrBalance.toFixed(4) : "?"}`
        );

        if (evrBalance !== null && evrBalance < totalEvr * 3) {
          console.warn(
            `[${new Date().toISOString()}] [LOW_EVR] Wallet ${creds.address} has ${evrBalance.toFixed(4)} EVR (< 3x renewal cost ${totalEvr} EVR). Top up soon!`
          );
        }

        if (enforceThreshold && remaining !== null && remaining > thresholdMoments) {
          console.log(`  Remaining (${remaining} moments) > threshold (${thresholdMoments}); no renewal needed yet.`);
          continue;
        }

        if (dryRun) {
          console.log(
            `  [DRY RUN] Would extend instance ${lease.instance.name} by ${extendMoments} moment(s) (~${totalEvr} EVR).`
          );
          continue;
        }

        if (evrBalance !== null && evrBalance < totalEvr) {
          console.error(
            `  [ERROR] Insufficient EVR (${evrBalance.toFixed(4)}) to extend ${entry.label} by ${extendMoments} moments (needs ${totalEvr} EVR).`
          );
          hadError = true;
          continue;
        }

        console.log(`  Extending lease for ${lease.instance.name} by ${extendMoments} moment(s) (~${totalEvr} EVR)...`);
        const res = await tenant.extendLease(lease.hostAddress, extendMoments, lease.instance.name);
        lease.expiryMoment = Number(res.expiryMoment);
        lease.lastRenewedAt = new Date().toISOString();
        if (evrBalance !== null) evrBalance = Math.max(0, evrBalance - totalEvr);

        if (entry.individualLeaseFile && fs.existsSync(path.dirname(entry.individualLeaseFile))) {
          saveLeaseState(entry.individualLeaseFile, lease);
        }
        clusterDirty = true;
        console.log(`  Lease renewed! New expiryMoment=${lease.expiryMoment}, tx=${res.extendRefId}`);
      } catch (err) {
        hadError = true;
        console.error(
          `[${new Date().toISOString()}] [${entry.label}] Renewal failed:`,
          err?.reason || err?.message || err
        );
      }
    }

    if (targets.mode === "cluster" && clusterDirty && targets.cluster) {
      targets.cluster.updatedAt = new Date().toISOString();
      saveClusterState(clusterFile, targets.cluster);
    }

    if (hadError && !daemon) {
      process.exitCode = 1;
    }
  } finally {
    await tenant.disconnect();
  }
}

let timer = null;
async function shutdown(sig) {
  console.log(`[${new Date().toISOString()}] Received ${sig}; shutting down lease renewer...`);
  if (timer) clearInterval(timer);
  if (xrplApi) {
    try {
      await xrplApi.disconnect();
    } catch {
      // ignore
    }
  }
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

try {
  await checkAndRenewAll();
  if (daemon) {
    console.log(
      `[${new Date().toISOString()}] Daemon active (${onChainMode ? "on-chain" : useCluster ? `cluster: ${clusterFile}` : `lease: ${leaseFile}`}); polling every ${intervalSec}s (threshold <= ${thresholdMoments} moments, extend +${extendMoments} moments).`
    );
    timer = setInterval(() => {
      checkAndRenewAll().catch((err) => {
        console.error(`[${new Date().toISOString()}] Renewal check failed:`, err?.message || err);
      });
    }, intervalSec * 1000);
    await new Promise(() => {});
  }
} finally {
  if (!daemon && xrplApi) {
    await xrplApi.disconnect();
  }
}
if (!daemon) {
  process.exit(process.exitCode || 0);
}
