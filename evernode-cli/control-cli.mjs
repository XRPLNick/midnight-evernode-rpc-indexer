#!/usr/bin/env node
/**
 * HotPocket Control Plane CLI for Midnight RPC + Indexer on Evernode.
 *
 * Examples:
 *   node control-cli.mjs status
 *   node control-cli.mjs logs --service midnight-indexer --lines 40
 *   node control-cli.mjs configure --rate-limit-rps 60 --max-conns-per-ip 80
 *   node control-cli.mjs configure --metrics-token "my-prometheus-secret"
 *   node control-cli.mjs restart --target indexer
 *   node control-cli.mjs snapshot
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
const SUPPORTED_CMDS = ["status", "logs", "configure", "restart", "snapshot"];

if (args.help || args.h || !SUPPORTED_CMDS.includes(cmd)) {
  console.log(`Usage: node control-cli.mjs <status|logs|configure|restart|snapshot> [options]

Common options:
  --lease-file <path>      Path to .evernode-lease.json (default: ./.evernode-lease.json)
  --url <wss://...>        Override HotPocket WebSocket URL (optional if lease file exists)
  --private-key <hex>      Override HotPocket private key hex
  --json                   Print raw JSON output (for logs)

Logs options (used with 'logs'):
  --service <name>         midnight-indexer | midnight-node | nginx | nginx-error | hpcore
  --lines <N>              Number of tail lines, 1..200 (default: 40)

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
  --metrics-token <secret>
  --cors-origin <origin>
  --rate-limit-rps <N>
  --rate-limit-burst <N>
  --max-conns-per-ip <N>
  --snapshot-url <https://...>
  --snapshot-sha256 <hex>
  --node-snapshot-url <https://...>
  --node-snapshot-sha256 <hex>

Restart options (used with 'restart'):
  --target <all|node|indexer|proxy>   (default: all)

Snapshot command ('snapshot'):
  Triggers an online WAL-safe SQLite backup inside /contract/midnight/snapshots/.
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
  } else if (cmd === "logs") {
    const service = String(args.service || "midnight-indexer").toLowerCase();
    const lines = Number(args.lines || 40);
    const res = await hpc.submitContractReadRequest(JSON.stringify({ cmd: "logs", service, lines }));
    if (args.json || !res?.ok) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`=== ${res.service} (last ${res.lines.length} lines) ===`);
      for (const line of res.lines) console.log(line);
    }
  } else if (cmd === "configure") {
    const config = {};
    const numKeys = new Set([
      "gp_tcp_port_1",
      "gp_tcp_port_2",
      "rate_limit_rps",
      "rate_limit_burst",
      "max_conns_per_ip",
    ]);
    const boolKeys = new Set(["enable_node", "enable_indexer"]);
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
      ["metrics-token", "metrics_token"],
      ["cors-origin", "cors_origin"],
      ["rate-limit-rps", "rate_limit_rps"],
      ["rate-limit-burst", "rate_limit_burst"],
      ["max-conns-per-ip", "max_conns_per_ip"],
      ["snapshot-url", "snapshot_url"],
      ["snapshot-sha256", "snapshot_sha256"],
      ["node-snapshot-url", "node_snapshot_url"],
      ["node-snapshot-sha256", "node_snapshot_sha256"],
    ];
    for (const [flag, key] of map) {
      if (args[flag] !== undefined) {
        config[key] = numKeys.has(key)
          ? Number(args[flag])
          : boolKeys.has(key)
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
  } else if (cmd === "snapshot") {
    const res = await sendConsensusCommand(hpc, { cmd: "snapshot" });
    console.log(JSON.stringify(res, null, 2));
  }
} finally {
  await hpc.close();
}
process.exit(0);
