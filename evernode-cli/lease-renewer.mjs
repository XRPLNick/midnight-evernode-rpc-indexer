#!/usr/bin/env node
/**
 * Autonomous Evernode Lease Renewer (single-instance or multi-host HA cluster).
 *
 * Evernode permanently deletes an instance and its `/contract` storage when its lease
 * expires. Run this script in `--daemon` mode (or install it as a systemd user service
 * via `scripts/install-renewer-service.sh`) to automatically extend all active Midnight
 * Evernode leases before expiry.
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_CLUSTER_FILE,
  DEFAULT_LEASE_FILE,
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

Options:
  --lease-file <path>          Single-instance lease JSON (default: ./.evernode-lease.json)
  --cluster-file <path>        Multi-host cluster JSON (renews ALL replicas in one daemon)
  --wallet-file <path>         Tenant wallet JSON (default: ./.evernode-mainnet-tenant.json if present)
  --moments <N>                Number of Evernode moments to add per extension (default: 12)
  --threshold-moments <N>      In --daemon mode, renew when <= N moments remain (default: 3)
  --interval-sec <seconds>     Polling interval in --daemon mode (default: 900)
  --daemon                     Keep running and auto-renew before expiry
  --dry-run                    Check expiry and calculate EVR cost without submitting tx

Environment:
  EV_TENANT_SECRET             Tenant Xahau wallet secret (optional if --wallet-file exists)
`);
  process.exit(0);
}

const useCluster = Boolean(args["cluster-file"]);
const clusterFile = useCluster ? path.resolve(String(args["cluster-file"])) : DEFAULT_CLUSTER_FILE;
const leaseFile = path.resolve(String(args["lease-file"] || DEFAULT_LEASE_FILE));
const extendMoments = Math.max(1, Number(args.moments || 12));
const thresholdMoments = Math.max(1, Number(args["threshold-moments"] || 3));
const intervalSec = Math.max(60, Number(args["interval-sec"] || 900));
const daemon = Boolean(args.daemon);
const dryRun = Boolean(args["dry-run"]);

function loadTargets() {
  if (useCluster) {
    const cluster = loadClusterState(clusterFile);
    return {
      mode: "cluster",
      network: cluster.evernodeNetwork || "mainnet",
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
    network: lease.evernodeNetwork || "mainnet",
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

const initialTargets = loadTargets();
const creds = loadWalletCredentials({
  args: {
    ...args,
    "tenant-address": args["tenant-address"] || initialTargets.entries[0]?.lease?.tenantAddress,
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

async function checkAndRenewAll() {
  const targets = loadTargets();
  if (targets.entries.length === 0) {
    console.warn(`[${new Date().toISOString()}] No leases found to monitor.`);
    return;
  }

  await ensureConnected(targets.network);

  const tenant = new evernode.TenantClient(creds.address, creds.secret || "sEdPlaceholderSecretForDryRun");
  await tenant.connect();

  try {
    const currentMoment = Number(await tenant.getMoment());
    let evrBalance = null;
    try {
      evrBalance = Number(await tenant.getEVRBalance());
    } catch {
      // non-fatal
    }

    let clusterDirty = false;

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
          `[${new Date().toISOString()}] [${entry.label}] Host=${lease.hostAddress} | Moment=${currentMoment} | Expiry=${lease.expiryMoment ?? "unknown"} | Remaining=${remaining ?? "unknown"} | Rate=${leaseFeePerMoment} EVR/mo | WalletEVR=${evrBalance !== null ? evrBalance.toFixed(4) : "?"}`
        );

        if (evrBalance !== null && evrBalance < totalEvr * 3) {
          console.warn(
            `[${new Date().toISOString()}] [LOW_EVR] Wallet ${creds.address} has ${evrBalance.toFixed(4)} EVR (< 3x renewal cost ${totalEvr} EVR). Top up soon!`
          );
        }

        if (daemon && remaining !== null && remaining > thresholdMoments) {
          console.log(`  Remaining (${remaining}) > threshold (${thresholdMoments}); no renewal needed yet.`);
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
      `[${new Date().toISOString()}] Daemon active (${useCluster ? `cluster: ${clusterFile}` : `lease: ${leaseFile}`}); polling every ${intervalSec}s (threshold <= ${thresholdMoments} moments, extend +${extendMoments} moments).`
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
  process.exit(0);
}
