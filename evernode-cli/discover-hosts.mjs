#!/usr/bin/env node
/**
 * Discover active Evernode hosts and filter them against Midnight hardware profiles.
 *
 * Usage:
 *   node discover-hosts.mjs --network mainnet --profile preprod
 *   node discover-hosts.mjs --network mainnet --min-ram 4096 --min-disk 20480 --limit 15
 */

import {
  PROFILE_SPECS,
  computePerInstanceSpecs,
  initEvernodeNetwork,
  parseArgs,
} from "./lib/evernode.mjs";

const { args } = parseArgs(process.argv.slice(2));

if (args.help || args.h) {
  console.log(`Usage: node discover-hosts.mjs [options]

Options:
  --network <mainnet|testnet|devnet>   Evernode network (default: mainnet)
  --profile <indexer-only|dev|preprod|preview|mainnet>
                                       Preset minimum RAM/Disk/CPU requirements (default: indexer-only)
  --min-ram <MB>                       Override minimum per-instance RAM in MB
  --min-disk <MB>                      Override minimum per-instance disk in MB
  --min-rep <0-255>                    Minimum host reputation score (default: 0)
  --max-fee <EVR>                      Maximum lease fee per moment in EVR
  --all                                Show top hosts even if below profile minimums
  --limit <N>                          Maximum rows to print (default: 20)
  --json                               Output JSON array
`);
  process.exit(0);
}

const network = String(args.network || process.env.EVERNODE_NETWORK || "mainnet");
const profileName = String(args.profile || "indexer-only").toLowerCase();
const profile = PROFILE_SPECS[profileName] || PROFILE_SPECS["indexer-only"];
const minRamMb = args["min-ram"] ? Number(args["min-ram"]) : profile.minRamMb;
const minDiskMb = args["min-disk"] ? Number(args["min-disk"]) : profile.minDiskMb;
const minRep = args["min-rep"] ? Number(args["min-rep"]) : 0;
const maxFee = args["max-fee"] ? Number(args["max-fee"]) : Infinity;
const showAll = Boolean(args.all);
const limit = Number(args.limit || 20);

const { evernode, xrplApi } = await initEvernodeNetwork(network, args.rippled || process.env.EVERNODE_RIPPLED_SERVER);

try {
  const client = await evernode.HookClientFactory.create(evernode.HookTypes.registry);
  await client.connect();
  // Pass getDomain=false so we don't fire thousands of per-host account_info RPCs on Xahau
  const allHosts = await client.getAllHostsFromLedger(false);
  const hosts = allHosts.filter((h) => h.active);
  await client.disconnect();

  const enriched = hosts
    .map((h) => ({
      address: h.address,
      country: h.countryCode || "--",
      version: h.version || "?",
      description: (h.description || "").slice(0, 28),
      ...computePerInstanceSpecs(h),
    }))
    .filter((h) => h.availableSlots > 0 && h.reputation >= minRep && h.leaseAmountEvr <= maxFee);

  const matching = enriched.filter((h) => h.ramPerInstanceMb >= minRamMb && h.diskPerInstanceMb >= minDiskMb);

  const sortFn = (a, b) =>
    b.ramPerInstanceMb - a.ramPerInstanceMb ||
    b.diskPerInstanceMb - a.diskPerInstanceMb ||
    b.reputation - a.reputation ||
    a.leaseAmountEvr - b.leaseAmountEvr;

  const list = (showAll ? enriched : matching).sort(sortFn).slice(0, limit);

  if (args.json) {
    console.log(JSON.stringify({ network, profile: profileName, minRamMb, minDiskMb, totalActiveWithSlots: enriched.length, matchingCount: matching.length, hosts: list }, null, 2));
  } else {
    console.log(`Evernode network : ${network}`);
    console.log(`Target profile   : ${profileName} (${profile.label})`);
    console.log(`Thresholds       : >= ${minRamMb} MB RAM/slot, >= ${minDiskMb} MB Disk/slot, rep >= ${minRep}`);
    console.log(`Active hosts w/ free slots: ${enriched.length} | Matching thresholds: ${matching.length}\n`);

    if (list.length === 0) {
      console.log("No public Evernode hosts met the exact per-instance RAM/disk thresholds.");
      console.log("Tip: Re-run with --all to inspect the largest available public hosts, use --profile indexer-only,");
      console.log("     or configure a dedicated self-hosted Evernode host (`evernode config resources <ram> <swap> <disk> 1`).");
    } else {
      console.log(
        [
          "HOST ADDRESS".padEnd(36),
          "RAM/SLOT".padStart(10),
          "DISK/SLOT".padStart(11),
          "CPU".padStart(6),
          "SLOTS".padStart(7),
          "REP".padStart(5),
          "EVR/MO".padStart(9),
          "CC",
          "VERSION",
        ].join("  ")
      );
      console.log("-".repeat(108));
      for (const h of list) {
        console.log(
          [
            h.address.padEnd(36),
            `${(h.ramPerInstanceMb / 1024).toFixed(1)} GB`.padStart(10),
            `${(h.diskPerInstanceMb / 1024).toFixed(1)} GB`.padStart(11),
            String(h.cpuPerInstance).padStart(6),
            `${h.availableSlots}/${h.maxInstances}`.padStart(7),
            String(h.reputation).padStart(5),
            h.leaseAmountEvr.toFixed(4).padStart(9),
            h.country.padEnd(2),
            h.version,
          ].join("  ")
        );
      }
    }
  }
} finally {
  await xrplApi.disconnect();
}
process.exit(0);
