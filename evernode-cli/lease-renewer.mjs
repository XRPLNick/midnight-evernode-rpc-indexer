#!/usr/bin/env node
/**
 * Evernode Lease Renewer (one-shot or background daemon).
 *
 * Evernode permanently deletes an instance and its `/contract` storage when its lease
 * expires. Run this script in `--daemon` mode (or via systemd/cron) to automatically
 * extend your Midnight RPC + Indexer lease before expiry.
 */

import {
  DEFAULT_LEASE_FILE,
  initEvernodeNetwork,
  loadLeaseState,
  parseArgs,
  saveLeaseState,
} from "./lib/evernode.mjs";

const { args } = parseArgs(process.argv.slice(2));

if (args.help || args.h) {
  console.log(`Usage: node lease-renewer.mjs [options]

Options:
  --lease-file <path>          Path to .evernode-lease.json (default: ./.evernode-lease.json)
  --moments <N>                Number of Evernode moments to add per extension (default: 6)
  --threshold-moments <N>      In --daemon mode, renew when <= N moments remain (default: 2)
  --interval-sec <seconds>     Polling interval in --daemon mode (default: 900)
  --daemon                     Keep running and auto-renew before expiry
  --dry-run                    Calculate EVR cost without submitting a transaction

Environment:
  EV_TENANT_SECRET             Tenant Xahau wallet secret (required unless --dry-run)
`);
  process.exit(0);
}

const leaseFile = String(args["lease-file"] || DEFAULT_LEASE_FILE);
const extendMoments = Math.max(1, Number(args.moments || 6));
const thresholdMoments = Math.max(1, Number(args["threshold-moments"] || 2));
const intervalSec = Math.max(60, Number(args["interval-sec"] || 900));
const daemon = Boolean(args.daemon);
const dryRun = Boolean(args["dry-run"]);

const lease = loadLeaseState(leaseFile);
const tenantSecret = String(args["tenant-secret"] || process.env.EV_TENANT_SECRET || "").trim();

if (!dryRun && !tenantSecret) {
  console.error("EV_TENANT_SECRET is required to submit Evernode extendLease transactions.");
  process.exit(1);
}

const { evernode, xrplApi } = await initEvernodeNetwork(
  lease.evernodeNetwork || "mainnet",
  args.rippled || process.env.EVERNODE_RIPPLED_SERVER
);

async function checkAndRenew() {
  const tenant = new evernode.TenantClient(lease.tenantAddress, tenantSecret || "sEdPlaceholderSecretForDryRun");
  await tenant.connect();

  try {
    const hostInfo = await tenant.getHostInfo(lease.hostAddress);
    if (!hostInfo || !hostInfo.active) {
      throw new Error(`Host ${lease.hostAddress} is not active or registered.`);
    }

    const currentMoment = await tenant.getMoment();
    const leaseFeePerMoment = Number(hostInfo.leaseAmount);
    const totalEvr = Number((leaseFeePerMoment * extendMoments).toFixed(8));
    const remaining = lease.expiryMoment ? Number(lease.expiryMoment) - Number(currentMoment) : null;

    console.log(
      `[${new Date().toISOString()}] Host=${lease.hostAddress} | CurrentMoment=${currentMoment} | ExpiryMoment=${lease.expiryMoment ?? "unknown"} | Remaining=${remaining ?? "unknown"} | Rate=${leaseFeePerMoment} EVR/moment`
    );

    if (daemon && remaining !== null && remaining > thresholdMoments) {
      console.log(`  Remaining (${remaining}) > threshold (${thresholdMoments}); no renewal needed yet.`);
      return;
    }

    if (dryRun) {
      console.log(`  [DRY RUN] Would extend instance ${lease.instance.name} by ${extendMoments} moment(s) for ${totalEvr} EVR.`);
      return;
    }

    console.log(`  Extending lease for ${lease.instance.name} by ${extendMoments} moment(s) (~${totalEvr} EVR)...`);
    const res = await tenant.extendLease(lease.hostAddress, extendMoments, lease.instance.name);
    lease.expiryMoment = Number(res.expiryMoment);
    lease.lastRenewedAt = new Date().toISOString();
    saveLeaseState(leaseFile, lease);
    console.log(`  Lease renewed! New expiryMoment=${lease.expiryMoment}, tx=${res.extendRefId}`);
  } finally {
    await tenant.disconnect();
  }
}

try {
  await checkAndRenew();
  if (daemon) {
    console.log(`Running in daemon mode (checking every ${intervalSec}s)...`);
    setInterval(() => {
      checkAndRenew().catch((err) => {
        console.error(`[${new Date().toISOString()}] Renewal check failed:`, err);
      });
    }, intervalSec * 1000);
    await new Promise(() => {});
  }
} finally {
  if (!daemon) {
    await xrplApi.disconnect();
  }
}
if (!daemon) {
  process.exit(0);
}
