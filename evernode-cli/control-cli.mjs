#!/usr/bin/env node
/**
 * HotPocket Control Plane CLI for Midnight RPC + Indexer on Evernode.
 *
 * Examples:
 *   node control-cli.mjs status
 *   node control-cli.mjs configure --network preprod --db-sync-url "postgresql://..."
 *   node control-cli.mjs restart --target indexer
 */

import {
  DEFAULT_LEASE_FILE,
  connectHotPocket,
  loadLeaseState,
  loadOrCreateHotPocketKeys,
  parseArgs,
  sendConsensusCommand,
} from "./lib/evernode.mjs";

const { args, positional } = parseArgs(process.argv.slice(2));
const cmd = (positional[0] || "status").toLowerCase();

if (args.help || args.h || !["status", "configure", "restart"].includes(cmd)) {
  console.log(`Usage: node control-cli.mjs <status|configure|restart> [options]

Common options:
  --lease-file <path>      Path to .evernode-lease.json (default: ./.evernode-lease.json)
  --url <wss://...>        Override HotPocket WebSocket URL (optional if lease file exists)
  --private-key <hex>      Override HotPocket private key hex

Configure options (used with 'configure'):
  --network <preprod|preview|mainnet|dev>
  --enable-node <true|false>
  --enable-indexer <true|false>
  --gp-tcp-port-1 <port>
  --gp-tcp-port-2 <port>
  --gp-port2-mode <rpc|p2p>
  --upstream-node-url <ws://...>
  --bootnodes <addrs>
  --db-sync-url <postgresql://...>
  --blockfrost-id <key>
  --rpc-api-key <key>

Restart options (used with 'restart'):
  --target <all|node|indexer|proxy>   (default: all)
`);
  process.exit(args.help || args.h ? 0 : 1);
}

let hpUrl = args.url || "";
let privKey = args["private-key"] || process.env.EV_USER_PRIVATE_KEY || "";

if (!hpUrl || !privKey) {
  const lease = loadLeaseState(String(args["lease-file"] || DEFAULT_LEASE_FILE));
  hpUrl = hpUrl || lease.endpoints?.hotpocketWs || `wss://${lease.instance.domain}:${lease.instance.userPort}`;
  privKey = privKey || lease.ownerPrivateKey || "";
}

const hpKeys = await loadOrCreateHotPocketKeys(privKey);
const hpc = await connectHotPocket(hpUrl, hpKeys.keys);

try {
  if (cmd === "status") {
    const res = await hpc.submitContractReadRequest(JSON.stringify({ cmd: "status" }));
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === "configure") {
    const config = {};
    const map = [
      ["network", "network"],
      ["enable-node", "enable_node"],
      ["enable-indexer", "enable_indexer"],
      ["gp-tcp-port-1", "gp_tcp_port_1"],
      ["gp-tcp-port-2", "gp_tcp_port_2"],
      ["gp-port2-mode", "gp_port2_mode"],
      ["upstream-node-url", "upstream_node_url"],
      ["bootnodes", "bootnodes"],
      ["db-sync-url", "db_sync_url"],
      ["blockfrost-id", "blockfrost_id"],
      ["rpc-api-key", "rpc_api_key"],
    ];
    for (const [flag, key] of map) {
      if (args[flag] !== undefined) {
        config[key] = ["gp_tcp_port_1", "gp_tcp_port_2"].includes(key)
          ? Number(args[flag])
          : ["enable_node", "enable_indexer"].includes(key)
          ? String(args[flag]).toLowerCase() !== "false"
          : args[flag];
      }
    }
    if (Object.keys(config).length === 0) {
      console.error("No configuration flags provided. Run `node control-cli.mjs --help`.");
      process.exit(1);
    }
    const res = await sendConsensusCommand(hpc, { cmd: "configure", config });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === "restart") {
    const target = String(args.target || "all");
    const res = await sendConsensusCommand(hpc, { cmd: "restart", target });
    console.log(JSON.stringify(res, null, 2));
  }
} finally {
  await hpc.close();
}
process.exit(0);
