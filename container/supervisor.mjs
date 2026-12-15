#!/usr/bin/env node
/**
 * Midnight RPC + Indexer Supervisor for Evernode (Sashimono)
 *
 * Manages up to 4 co-located processes inside a single Evernode container:
 *   1. hpcore             — Evernode HotPocket control plane (when /contract/cfg/hp.cfg exists)
 *   2. midnight-node      — Substrate archive RPC node (optional; can point indexer to external node)
 *   3. indexer-standalone — Midnight Rust + SQLite GraphQL Indexer (v4.4.x)
 *   4. nginx              — Dynamic HTTP/WS gateway on Evernode's assigned GP TCP ports
 *
 * Configuration resolution priority (highest -> lowest):
 *   1. /contract/midnight/control/config.json  (written via HotPocket owner command or operator)
 *   2. /contract/cfg/hp.cfg -> contract.environment (set during Evernode acquire/initiate)
 *   3. Process environment variables (Docker/Podman `-e`)
 *   4. Safe defaults (`dev` / `preprod` ready)
 *
 * Secrets (APP__INFRA__SECRET, BLOCKFROST_ID, DB_SYNC_POSTGRES_CONNECTION_STRING) are absorbed
 * into mode-0600 files under /contract/midnight/secrets/ so indexer-standalone reads them via
 * APP__*_FILE without exposing them in /proc/<pid>/environ.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { generateNginxConfig } from "./nginx-conf.mjs";

const CONTRACT_DIR = process.argv[2] || process.env.CONTRACT_DIR || "/contract";
const DATA_ROOT = path.join(CONTRACT_DIR, "midnight");
const NODE_DATA_DIR = path.join(DATA_ROOT, "node");
const INDEXER_DATA_DIR = path.join(DATA_ROOT, "indexer");
const LOGS_DIR = path.join(DATA_ROOT, "logs");
const CONTROL_DIR = path.join(DATA_ROOT, "control");
const SECRETS_DIR = path.join(DATA_ROOT, "secrets");
const CONFIG_FILE = path.join(CONTROL_DIR, "config.json");
const PENDING_SECRETS_FILE = path.join(CONTROL_DIR, "pending-secrets.json");
const RESTART_TRIGGER_FILE = path.join(CONTROL_DIR, "restart.trigger");
const STATUS_FILE = path.join(DATA_ROOT, "status.json");
const NGINX_CONF_PATH = "/tmp/nginx/midnight.conf";
const HP_CFG_PATH = path.join(CONTRACT_DIR, "cfg", "hp.cfg");

const INTERNAL_STATUS_PORT = 48080;
const INTERNAL_INDEXER_PORT = 48088;
const INTERNAL_RPC_PORT = 49944;
const ENV_VARS_FILE = path.join(CONTRACT_DIR, "env.vars");

const NETWORK_PRESETS = {
  dev: {
    cfgPreset: "dev",
    indexerNetworkId: "undeployed",
    needsDbSync: false,
  },
  undeployed: {
    cfgPreset: "dev",
    indexerNetworkId: "undeployed",
    needsDbSync: false,
  },
  preview: {
    cfgPreset: "preview",
    indexerNetworkId: "preview",
    needsDbSync: true,
  },
  preprod: {
    cfgPreset: "preprod",
    indexerNetworkId: "preprod",
    needsDbSync: true,
  },
  mainnet: {
    cfgPreset: "mainnet",
    indexerNetworkId: "mainnet",
    needsDbSync: true,
  },
};

export function parseBool(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  if (typeof val === "boolean") return val;
  const s = String(val).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

export function resolveNetworkPreset(rawNetwork) {
  const key = String(rawNetwork || "preprod").trim().toLowerCase();
  return NETWORK_PRESETS[key] || {
    cfgPreset: key,
    indexerNetworkId: key,
    needsDbSync: key !== "dev" && key !== "local" && key !== "undeployed",
  };
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    log("warn", `Failed reading JSON ${filePath}: ${err.message}`);
    return {};
  }
}

export function parseEnvVarsFile(content) {
  const out = {};
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

function readEnvVarsSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    return parseEnvVarsFile(fs.readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
}

export function mergeRuntimeConfig({ env = process.env, hpCfg = {}, controlCfg = {}, sashiVars = {} }) {
  const hpEnv = (hpCfg?.contract && typeof hpCfg.contract.environment === "object" && hpCfg.contract.environment) || {};
  const pick = (controlKey, envKey, fallback) => {
    if (controlCfg[controlKey] !== undefined && controlCfg[controlKey] !== null && controlCfg[controlKey] !== "") {
      return controlCfg[controlKey];
    }
    if (hpEnv[envKey] !== undefined && hpEnv[envKey] !== null && hpEnv[envKey] !== "") {
      return hpEnv[envKey];
    }
    if (env[envKey] !== undefined && env[envKey] !== null && env[envKey] !== "") {
      return env[envKey];
    }
    return fallback;
  };

  // Sashimono 1.0.1+ writes /contract/env.vars with INTERNAL_GPTCP1_PORT / EXTERNAL_GPTCP1_PORT
  const sashiGp1 = Number(sashiVars.INTERNAL_GPTCP1_PORT || sashiVars.EXTERNAL_GPTCP1_PORT || 0);
  const sashiGp2 = Number(sashiVars.INTERNAL_GPTCP2_PORT || sashiVars.EXTERNAL_GPTCP2_PORT || 0);

  const network = String(pick("network", "MIDNIGHT_NETWORK", "dev")).trim().toLowerCase();
  const preset = resolveNetworkPreset(network);
  const enableNode = parseBool(pick("enable_node", "ENABLE_NODE", true), true);
  const enableIndexer = parseBool(pick("enable_indexer", "ENABLE_INDEXER", true), true);
  const enableHpcoreRaw = String(pick("enable_hpcore", "ENABLE_HPCORE", "auto")).trim().toLowerCase();
  const gpTcpPort1 = Number(pick("gp_tcp_port_1", "GP_TCP_PORT_1", sashiGp1 || 8088));
  const gpTcpPort2 = Number(pick("gp_tcp_port_2", "GP_TCP_PORT_2", sashiGp2 || 9944));
  const gpPort2Mode = String(pick("gp_port2_mode", "GP_PORT2_MODE", "rpc")).trim().toLowerCase();
  const upstreamNodeUrl = String(
    pick("upstream_node_url", "UPSTREAM_NODE_URL", `ws://127.0.0.1:${INTERNAL_RPC_PORT}`)
  ).trim();
  const nodeName = String(pick("node_name", "MIDNIGHT_NODE_NAME", "midnight-evernode-rpc")).trim();
  const bootnodesRaw = pick("bootnodes", "MIDNIGHT_BOOTNODES", "");
  const bootnodes = Array.isArray(bootnodesRaw)
    ? bootnodesRaw.map((s) => String(s).trim()).filter(Boolean)
    : String(bootnodesRaw)
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  const landlock = parseBool(pick("landlock", "MIDNIGHT_LANDLOCK", false), false);
  const rustLog = String(
    pick(
      "rust_log",
      "INDEXER_RUST_LOG",
      "midnight_indexer=info,chain_indexer=info,indexer_api=info,wallet_indexer=info,spo_indexer=info,fastrace_opentelemetry=off,warn"
    )
  ).trim();
  const corsOrigin = String(pick("cors_origin", "CORS_ORIGIN", "*")).trim();
  const rpcApiKey = String(pick("rpc_api_key", "RPC_API_KEY", "")).trim();
  const extraNodeArgsRaw = pick("extra_node_args", "MIDNIGHT_EXTRA_NODE_ARGS", "");
  const extraNodeArgs = Array.isArray(extraNodeArgsRaw)
    ? extraNodeArgsRaw.map(String)
    : String(extraNodeArgsRaw).trim()
    ? String(extraNodeArgsRaw).trim().split(/\s+/)
    : [];

  const autoWireControlContract = parseBool(
    pick("auto_wire_control_contract", "AUTO_WIRE_CONTROL_CONTRACT", true),
    true
  );

  return {
    network,
    cfgPreset: String(pick("cfg_preset", "CFG_PRESET", preset.cfgPreset)),
    indexerNetworkId: String(pick("indexer_network_id", "APP__APPLICATION__NETWORK_ID", preset.indexerNetworkId)),
    needsDbSync: preset.needsDbSync,
    enableNode,
    enableIndexer,
    enableHpcoreMode: enableHpcoreRaw,
    autoWireControlContract,
    gpTcpPort1,
    gpTcpPort2,
    gpPort2Mode: gpPort2Mode === "p2p" ? "p2p" : "rpc",
    upstreamNodeUrl: enableNode ? `ws://127.0.0.1:${INTERNAL_RPC_PORT}` : upstreamNodeUrl,
    nodeName,
    bootnodes,
    landlock,
    rustLog,
    corsOrigin,
    rpcApiKey,
    extraNodeArgs,
    // Secrets sourced from env / hp.cfg initially (also absorbed from control/pending-secrets.json)
    initialIndexerSecret: String(pick("indexer_secret", "APP__INFRA__SECRET", "")).trim(),
    initialBlockfrostId: String(pick("blockfrost_id", "APP__INFRA__SPO_NODE__BLOCKFROST_ID", "")).trim(),
    initialDbSyncUrl: String(pick("db_sync_url", "DB_SYNC_POSTGRES_CONNECTION_STRING", "")).trim(),
  };
}

function log(level, msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [supervisor] [${level.toUpperCase()}] ${msg}`);
}

function ensureDirs() {
  for (const dir of [DATA_ROOT, NODE_DATA_DIR, INDEXER_DATA_DIR, LOGS_DIR, CONTROL_DIR, SECRETS_DIR, "/tmp/nginx", "/var/run/indexer-standalone"]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // Allow HotPocket contract user (10000:0) to read status and write control IPC files
  try {
    fs.chmodSync(DATA_ROOT, 0o775);
    fs.chmodSync(CONTROL_DIR, 0o775);
    fs.chmodSync(SECRETS_DIR, 0o700);
  } catch {
    // Non-fatal in restricted rootless environments
  }
}

function readSecretFile(name) {
  const p = path.join(SECRETS_DIR, name);
  if (!fs.existsSync(p)) return "";
  return fs.readFileSync(p, "utf8").trim();
}

function writeSecretFile(name, value) {
  const p = path.join(SECRETS_DIR, name);
  fs.writeFileSync(p, `${value.trim()}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(p, 0o600);
  } catch {
    // ignore
  }
  return p;
}

function absorbSecrets(cfg) {
  // Check if HotPocket control contract dropped pending secrets
  if (fs.existsSync(PENDING_SECRETS_FILE)) {
    const pending = readJsonSafe(PENDING_SECRETS_FILE);
    if (pending.indexer_secret && /^[0-9a-fA-F]{64}$/.test(String(pending.indexer_secret).trim())) {
      writeSecretFile("indexer_secret", String(pending.indexer_secret).trim());
    }
    if (pending.blockfrost_id) {
      writeSecretFile("blockfrost_id", String(pending.blockfrost_id).trim());
    }
    if (pending.db_sync_url) {
      writeSecretFile("db_sync_url", String(pending.db_sync_url).trim());
    }
    if (pending.rpc_api_key !== undefined) {
      writeSecretFile("rpc_api_key", String(pending.rpc_api_key).trim());
    }
    try {
      fs.unlinkSync(PENDING_SECRETS_FILE);
    } catch {
      // ignore
    }
  }

  // Ensure indexer_secret exists (32-byte hex required by indexer-standalone)
  let indexerSecret = readSecretFile("indexer_secret");
  if (!indexerSecret) {
    if (cfg.initialIndexerSecret && /^[0-9a-fA-F]{64}$/.test(cfg.initialIndexerSecret)) {
      indexerSecret = cfg.initialIndexerSecret;
    } else {
      indexerSecret = crypto.randomBytes(32).toString("hex");
      log("info", "Generated persistent 32-byte hex secret at /contract/midnight/secrets/indexer_secret");
    }
    writeSecretFile("indexer_secret", indexerSecret);
  }

  // Ensure blockfrost_id exists (non-empty string required by indexer-standalone)
  let blockfrostId = readSecretFile("blockfrost_id");
  if (!blockfrostId) {
    blockfrostId = cfg.initialBlockfrostId || "placeholder-spo-disabled";
    writeSecretFile("blockfrost_id", blockfrostId);
  }

  // Optional db-sync PostgreSQL connection string for live Midnight networks
  let dbSyncUrl = readSecretFile("db_sync_url");
  if (!dbSyncUrl && cfg.initialDbSyncUrl) {
    dbSyncUrl = cfg.initialDbSyncUrl;
    writeSecretFile("db_sync_url", dbSyncUrl);
  }

  const storedApiKey = readSecretFile("rpc_api_key");
  const effectiveRpcApiKey = storedApiKey || cfg.rpcApiKey;

  return {
    indexerSecretPath: path.join(SECRETS_DIR, "indexer_secret"),
    blockfrostIdPath: path.join(SECRETS_DIR, "blockfrost_id"),
    dbSyncUrl,
    effectiveRpcApiKey,
  };
}

class ManagedProcess {
  constructor(name, buildSpec) {
    this.name = name;
    this.buildSpec = buildSpec;
    this.child = null;
    this.stopping = false;
    this.restartCount = 0;
    this.lastExit = null;
    this.startedAt = null;
    this.restartTimer = null;
    this.disabledReason = null;
  }

  start() {
    this.stopping = false;
    this.disabledReason = null;
    const spec = this.buildSpec();
    if (!spec) {
      this.disabledReason = "disabled_by_config";
      return;
    }
    if (spec.skipReason) {
      this.disabledReason = spec.skipReason;
      log("warn", `[${this.name}] skipped: ${spec.skipReason}`);
      return;
    }

    log("info", `[${this.name}] starting: ${spec.cmd} ${spec.args.join(" ")}`);
    const logStream = fs.createWriteStream(path.join(LOGS_DIR, `${this.name}.log`), { flags: "a" });
    this.startedAt = new Date().toISOString();
    this.child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd || "/",
      env: spec.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const prefix = `[${this.name}] `;
    this.child.stdout.on("data", (chunk) => {
      logStream.write(chunk);
      if (process.env.SUPERVISOR_ECHO_LOGS === "1") {
        process.stdout.write(prefix + chunk.toString());
      }
    });
    this.child.stderr.on("data", (chunk) => {
      logStream.write(chunk);
      if (process.env.SUPERVISOR_ECHO_LOGS === "1") {
        process.stderr.write(prefix + chunk.toString());
      }
    });

    this.child.on("exit", (code, signal) => {
      logStream.end();
      this.lastExit = { code, signal, at: new Date().toISOString() };
      this.child = null;
      if (this.stopping) {
        log("info", `[${this.name}] stopped cleanly (code=${code}, signal=${signal})`);
        return;
      }
      this.restartCount += 1;
      const delayMs = Math.min(30000, 1500 * Math.pow(2, Math.min(this.restartCount - 1, 4)));
      log("warn", `[${this.name}] exited unexpectedly (code=${code}, signal=${signal}); restarting in ${delayMs}ms`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.stopping) this.start();
      }, delayMs);
    });
  }

  async stop(signal = "SIGINT", timeoutMs = 62000) {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (!this.child) return;

    const proc = this.child;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(() => {
        if (this.child === proc) {
          log("warn", `[${this.name}] did not exit within ${timeoutMs}ms; sending SIGKILL`);
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        done();
      }, timeoutMs);
      proc.once("exit", done);
      try {
        proc.kill(signal);
      } catch {
        done();
      }
    });
  }

  summary() {
    return {
      running: Boolean(this.child && this.child.exitCode === null),
      pid: this.child ? this.child.pid : null,
      startedAt: this.startedAt,
      restartCount: this.restartCount,
      lastExit: this.lastExit,
      disabledReason: this.disabledReason,
    };
  }
}

async function httpJsonRpc(port, method, params = [], timeoutMs = 2500) {
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            resolve(parsed.result ?? null);
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function httpGetStatus(port, reqPath, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: reqPath, timeout: timeoutMs }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode, body: body.trim() }));
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ status: 0, body: "timeout" });
    });
    req.on("error", (err) => resolve({ status: 0, body: err.message }));
  });
}

async function httpGraphql(port, query, timeoutMs = 2500) {
  const payload = JSON.stringify({ query });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/api/v4/graphql",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function main() {
  ensureDirs();

  let currentCfg = null;
  let currentSecrets = null;
  let lastConfigFingerprint = "";
  let shuttingDown = false;
  const bootTime = Date.now();

  const loadConfig = () => {
    const hpCfg = readJsonSafe(HP_CFG_PATH);
    const controlCfg = readJsonSafe(CONFIG_FILE);
    const sashiVars = readEnvVarsSafe(ENV_VARS_FILE);
    const cfg = mergeRuntimeConfig({ env: process.env, hpCfg, controlCfg, sashiVars });
    const secrets = absorbSecrets(cfg);
    return { cfg, secrets, hpCfg };
  };

  let { cfg, secrets, hpCfg } = loadConfig();
  currentCfg = cfg;
  currentSecrets = secrets;

  // On fresh Evernode instances, Sashimono sets bin_path="bootstrap_contract" and bin_args="<owner_pubkey>".
  // Wire our pre-bundled HotPocket control contract directly so deploy-evernode.mjs can push GP ports
  // and off-chain secrets immediately over the owner-authenticated HotPocket WebSocket.
  if (currentCfg.autoWireControlContract && fs.existsSync(HP_CFG_PATH)) {
    try {
      const liveHpCfg = readJsonSafe(HP_CFG_PATH);
      if (liveHpCfg?.contract?.bin_path === "bootstrap_contract") {
        const ownerPubkey = String(liveHpCfg.contract.bin_args || "").trim();
        liveHpCfg.contract.environment = liveHpCfg.contract.environment || {};
        if (ownerPubkey && !liveHpCfg.contract.environment.OWNER_PUBKEY) {
          liveHpCfg.contract.environment.OWNER_PUBKEY = ownerPubkey;
        }
        liveHpCfg.contract.bin_path = "/usr/bin/node";
        liveHpCfg.contract.bin_args = "/opt/midnight-evernode/contract/index.js";
        fs.writeFileSync(HP_CFG_PATH, JSON.stringify(liveHpCfg, null, 2), "utf8");
        hpCfg = liveHpCfg;
        log("info", "Wired pre-bundled HotPocket control contract into /contract/cfg/hp.cfg");
      }
    } catch (err) {
      log("warn", `Could not auto-wire HotPocket control contract: ${err.message}`);
    }
  }

  const shouldRunHpcore = () => {
    if (currentCfg.enableHpcoreMode === "false" || currentCfg.enableHpcoreMode === "0") {
      return false;
    }
    if (!fs.existsSync(HP_CFG_PATH)) {
      return false;
    }
    if (currentCfg.enableHpcoreMode === "true" || currentCfg.enableHpcoreMode === "1") {
      return true;
    }
    // Auto mode: run hpcore if external hpfs is enabled (real Sashimono host) or /dev/fuse exists
    const isExternalHpfs = Boolean(hpCfg?.hpfs?.external);
    return isExternalHpfs || fs.existsSync("/dev/fuse");
  };

  const hpcoreProc = new ManagedProcess("hpcore", () => {
    if (!shouldRunHpcore()) return null;
    return {
      cmd: "/usr/local/bin/hotpocket/hpcore",
      args: ["run", CONTRACT_DIR],
      cwd: CONTRACT_DIR,
      env: { ...process.env },
    };
  });

  const nodeProc = new ManagedProcess("midnight-node", () => {
    if (!currentCfg.enableNode) return null;
    if (!fs.existsSync("/midnight-node")) {
      return {
        skipReason:
          "Local /midnight-node binary not present (indexer-only image). Set ENABLE_NODE=false and UPSTREAM_NODE_URL=wss://...",
      };
    }
    if (currentCfg.needsDbSync && !currentSecrets.dbSyncUrl) {
      return {
        skipReason: `Network '${currentCfg.network}' requires DB_SYNC_POSTGRES_CONNECTION_STRING (cardano-db-sync). Set it via config or switch to MIDNIGHT_NETWORK=dev / ENABLE_NODE=false.`,
      };
    }

    // IMPORTANT: Passing CLI args to /midnight-node overrides the preset's `args` array
    // (e.g. stripping `--dev` & archive flags from dev.toml). Configure base path, RPC port,
    // bootnodes, and extra flags via Midnight's native env-var config system instead.
    const appendArgs = [];
    if (currentCfg.cfgPreset !== "dev") {
      appendArgs.push(
        "--name",
        currentCfg.nodeName,
        "--rpc-cors",
        "all",
        "--state-pruning",
        "archive",
        "--blocks-pruning",
        "archive",
        "--port",
        String(currentCfg.gpPort2Mode === "p2p" ? currentCfg.gpTcpPort2 : 30333)
      );
    }
    appendArgs.push(...currentCfg.extraNodeArgs);

    const env = {
      PATH: process.env.PATH,
      HOME: "/tmp",
      RUST_BACKTRACE: "1",
      CFG_PRESET: currentCfg.cfgPreset,
      BASE_PATH: NODE_DATA_DIR,
      RPC_PORT: String(INTERNAL_RPC_PORT),
      LANDLOCK: currentCfg.landlock ? "true" : "false",
      SHOW_CONFIG: "false",
      SHOW_SECRETS: "false",
    };

    if (appendArgs.length > 0) {
      env.APPEND_ARGS = appendArgs.join(" ");
    }
    if (currentCfg.bootnodes.length > 0) {
      env.BOOTNODES = currentCfg.bootnodes.join(" ");
    }

    // On live networks (preview/preprod/mainnet), run strictly as a non-validator archive RPC node.
    // On dev/local, leave VALIDATOR unset so `--dev` authors blocks for local indexing.
    if (currentCfg.cfgPreset !== "dev") {
      env.VALIDATOR = "false";
    }

    if (currentSecrets.dbSyncUrl) {
      env.DB_SYNC_POSTGRES_CONNECTION_STRING = currentSecrets.dbSyncUrl;
    }

    return {
      cmd: "/midnight-node",
      args: [],
      cwd: "/",
      env,
    };
  });

  const indexerProc = new ManagedProcess("midnight-indexer", () => {
    if (!currentCfg.enableIndexer) return null;
    if (currentCfg.enableNode && currentCfg.needsDbSync && !currentSecrets.dbSyncUrl) {
      return {
        skipReason: "Waiting for local midnight-node (missing DB_SYNC_POSTGRES_CONNECTION_STRING).",
      };
    }

    fs.mkdirSync("/var/run/indexer-standalone", { recursive: true });
    fs.writeFileSync("/var/run/indexer-standalone/running", "1\n");

    const env = {
      PATH: process.env.PATH,
      HOME: "/tmp",
      RUST_LOG: currentCfg.rustLog,
      APP__APPLICATION__NETWORK_ID: currentCfg.indexerNetworkId,
      APP__INFRA__NODE__URL: currentCfg.upstreamNodeUrl,
      APP__INFRA__SPO_NODE__URL: currentCfg.upstreamNodeUrl,
      APP__INFRA__STORAGE__CNN_URL: path.join(INDEXER_DATA_DIR, "indexer.sqlite"),
      APP__INFRA__LEDGER_DB__CNN_URL: path.join(INDEXER_DATA_DIR, "ledger-db.sqlite"),
      APP__INFRA__API__ADDRESS: "127.0.0.1",
      APP__INFRA__API__PORT: String(INTERNAL_INDEXER_PORT),
      APP__INFRA__SECRET_FILE: currentSecrets.indexerSecretPath,
      APP__INFRA__SPO_NODE__BLOCKFROST_ID_FILE: currentSecrets.blockfrostIdPath,
    };

    return {
      cmd: "/usr/local/bin/indexer-standalone",
      args: [],
      cwd: "/opt/indexer-standalone",
      env,
    };
  });

  const nginxProc = new ManagedProcess("nginx", () => {
    const nginxConf = generateNginxConfig({
      gpTcpPort1: currentCfg.gpTcpPort1,
      gpTcpPort2: currentCfg.gpTcpPort2,
      gpPort2Mode: currentCfg.gpPort2Mode,
      internalStatusPort: INTERNAL_STATUS_PORT,
      internalIndexerPort: INTERNAL_INDEXER_PORT,
      internalRpcPort: INTERNAL_RPC_PORT,
      enableNode: currentCfg.enableNode,
      upstreamNodeUrl: currentCfg.upstreamNodeUrl,
      rpcApiKey: currentSecrets.effectiveRpcApiKey,
      corsOrigin: currentCfg.corsOrigin,
    });
    fs.writeFileSync(NGINX_CONF_PATH, nginxConf, "utf8");
    return {
      cmd: "/usr/sbin/nginx",
      args: ["-c", NGINX_CONF_PATH, "-g", "daemon off;"],
      cwd: "/",
      env: { PATH: process.env.PATH },
    };
  });

  const latestStatus = {
    service: "midnight-evernode-rpc-indexer",
    healthy: false,
    startedAt: new Date(bootTime).toISOString(),
    updatedAt: new Date().toISOString(),
    uptimeSeconds: 0,
    versions: {
      midnightNodeTag: process.env.MIDNIGHT_NODE_TAG || "unknown",
      midnightIndexerTag: process.env.MIDNIGHT_INDEXER_TAG || "unknown",
    },
    config: {},
    processes: {},
    node: { reachable: false },
    indexer: { live: false, ready: false },
  };

  function safeConfigSummary(c, s) {
    return {
      network: c.network,
      cfgPreset: c.cfgPreset,
      indexerNetworkId: c.indexerNetworkId,
      enableNode: c.enableNode,
      enableIndexer: c.enableIndexer,
      gpTcpPort1: c.gpTcpPort1,
      gpTcpPort2: c.gpTcpPort2,
      gpPort2Mode: c.gpPort2Mode,
      upstreamNodeUrl: c.upstreamNodeUrl,
      authEnabled: Boolean(s.effectiveRpcApiKey),
      dbSyncConfigured: Boolean(s.dbSyncUrl),
    };
  }

  async function refreshStatus() {
    latestStatus.updatedAt = new Date().toISOString();
    latestStatus.uptimeSeconds = Math.floor((Date.now() - bootTime) / 1000);
    latestStatus.config = safeConfigSummary(currentCfg, currentSecrets);
    latestStatus.processes = {
      hpcore: hpcoreProc.summary(),
      midnightNode: nodeProc.summary(),
      midnightIndexer: indexerProc.summary(),
      nginx: nginxProc.summary(),
    };

    if (currentCfg.enableNode) {
      try {
        const [health, chain, header] = await Promise.all([
          httpJsonRpc(INTERNAL_RPC_PORT, "system_health"),
          httpJsonRpc(INTERNAL_RPC_PORT, "system_chain"),
          httpJsonRpc(INTERNAL_RPC_PORT, "chain_getHeader"),
        ]);
        latestStatus.node = {
          reachable: true,
          chain,
          peers: health?.peers ?? 0,
          isSyncing: Boolean(health?.isSyncing),
          bestBlockNumber: header?.number ? parseInt(header.number, 16) : null,
          parentHash: header?.parentHash ?? null,
        };
      } catch (err) {
        latestStatus.node = { reachable: false, error: err.message };
      }
    } else {
      latestStatus.node = { reachable: false, externalMode: true, upstream: currentCfg.upstreamNodeUrl };
    }

    if (currentCfg.enableIndexer) {
      const [liveRes, readyRes] = await Promise.all([
        httpGetStatus(INTERNAL_INDEXER_PORT, "/live"),
        httpGetStatus(INTERNAL_INDEXER_PORT, "/ready"),
      ]);
      let indexedBlock = null;
      if (liveRes.status === 200) {
        try {
          const gql = await httpGraphql(INTERNAL_INDEXER_PORT, "{ block { height hash } }");
          indexedBlock = gql?.data?.block ?? null;
        } catch {
          // ignore transient GraphQL warmup errors
        }
      }
      latestStatus.indexer = {
        live: liveRes.status === 200,
        ready: readyRes.status === 200,
        readyMessage: readyRes.status === 200 ? "caught_up" : readyRes.body,
        latestBlock: indexedBlock,
      };
    } else {
      latestStatus.indexer = { live: false, ready: false, disabled: true };
    }

    const nodeOk = !currentCfg.enableNode || latestStatus.node.reachable;
    const indexerOk = !currentCfg.enableIndexer || latestStatus.indexer.live;
    latestStatus.healthy = Boolean(nodeOk && indexerOk && latestStatus.processes.nginx.running);

    try {
      const tmp = `${STATUS_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(latestStatus, null, 2), { mode: 0o664 });
      fs.renameSync(tmp, STATUS_FILE);
    } catch (err) {
      log("warn", `Failed writing ${STATUS_FILE}: ${err.message}`);
    }
  }

  // Internal HTTP status server (proxied by Nginx at /health and /status)
  const statusServer = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/health") {
      res.statusCode = latestStatus.healthy ? 200 : 503;
      res.end(
        JSON.stringify({
          status: latestStatus.healthy ? "ok" : "starting",
          network: currentCfg.network,
          nodeReachable: latestStatus.node.reachable,
          indexerLive: latestStatus.indexer.live,
          indexerReady: latestStatus.indexer.ready,
          bestBlockNumber: latestStatus.node.bestBlockNumber ?? null,
          indexedHeight: latestStatus.indexer.latestBlock?.height ?? null,
        })
      );
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify(latestStatus, null, 2));
  });

  await new Promise((resolve) => statusServer.listen(INTERNAL_STATUS_PORT, "127.0.0.1", resolve));
  log("info", `Internal status server listening on 127.0.0.1:${INTERNAL_STATUS_PORT}`);

  const fingerprint = (c, s) =>
    JSON.stringify({ ...safeConfigSummary(c, s), bootnodes: c.bootnodes, extraNodeArgs: c.extraNodeArgs, landlock: c.landlock });

  lastConfigFingerprint = fingerprint(currentCfg, currentSecrets);

  // Start services in dependency order
  hpcoreProc.start();
  nodeProc.start();
  nginxProc.start();

  // Wait briefly for local midnight-node RPC socket (and block #1 on fresh dev chain)
  // before starting indexer-standalone so spo-indexer sees block #1 on its first probe.
  if (currentCfg.enableNode && currentCfg.enableIndexer && (!currentCfg.needsDbSync || currentSecrets.dbSyncUrl)) {
    log("info", "Waiting up to 60s for midnight-node RPC before starting indexer-standalone...");
    for (let i = 0; i < 60 && !shuttingDown; i++) {
      try {
        const header = await httpJsonRpc(INTERNAL_RPC_PORT, "chain_getHeader", [], 1000);
        const blockNum = header?.number ? parseInt(header.number, 16) : 0;
        if (currentCfg.cfgPreset !== "dev" || blockNum >= 1) {
          log("info", `midnight-node RPC ready at block #${blockNum}; launching indexer-standalone.`);
          break;
        }
      } catch {
        // node still starting
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  if (!shuttingDown) {
    indexerProc.start();
  }

  await refreshStatus();

  // Periodic health probe + config/restart watcher (every 5s)
  const pollInterval = setInterval(async () => {
    if (shuttingDown) return;
    try {
      // Handle explicit restart triggers from HotPocket control contract
      if (fs.existsSync(RESTART_TRIGGER_FILE)) {
        const target = fs.readFileSync(RESTART_TRIGGER_FILE, "utf8").trim().toLowerCase() || "all";
        fs.unlinkSync(RESTART_TRIGGER_FILE);
        log("info", `Restart trigger received for target='${target}'`);
        if (target === "all" || target === "indexer") {
          await indexerProc.stop("SIGINT", 62000);
          indexerProc.start();
        }
        if (target === "all" || target === "node") {
          await nodeProc.stop("SIGINT", 20000);
          nodeProc.start();
        }
        if (target === "all" || target === "proxy" || target === "nginx") {
          await nginxProc.stop("SIGTERM", 5000);
          nginxProc.start();
        }
      }

      // Detect dynamic config updates (e.g. gp_tcp_port_1 / gp_tcp_port_2 pushed after Evernode acquire)
      const reloaded = loadConfig();
      const nextFp = fingerprint(reloaded.cfg, reloaded.secrets);
      if (nextFp !== lastConfigFingerprint) {
        log("info", "Detected runtime configuration update; applying changes...");
        const prev = currentCfg;
        currentCfg = reloaded.cfg;
        currentSecrets = reloaded.secrets;
        hpCfg = reloaded.hpCfg;
        lastConfigFingerprint = nextFp;

        await nginxProc.stop("SIGTERM", 5000);
        nginxProc.start();

        const nodeChanged =
          prev.network !== currentCfg.network ||
          prev.enableNode !== currentCfg.enableNode ||
          prev.gpPort2Mode !== currentCfg.gpPort2Mode ||
          prev.gpTcpPort2 !== currentCfg.gpTcpPort2 ||
          JSON.stringify(prev.bootnodes) !== JSON.stringify(currentCfg.bootnodes);

        if (nodeChanged) {
          await indexerProc.stop("SIGINT", 62000);
          await nodeProc.stop("SIGINT", 20000);
          nodeProc.start();
          indexerProc.start();
        } else if (prev.enableIndexer !== currentCfg.enableIndexer || prev.upstreamNodeUrl !== currentCfg.upstreamNodeUrl) {
          await indexerProc.stop("SIGINT", 62000);
          indexerProc.start();
        }
      }

      await refreshStatus();
    } catch (err) {
      log("warn", `Poll loop error: ${err.message}`);
    }
  }, 5000);

  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(pollInterval);
    log("info", `Received ${sig}; shutting down services gracefully...`);
    // Stop indexer first with full 60s grace period for SQLite flush (per midnight-indexer docs/operations.md)
    await nginxProc.stop("SIGTERM", 5000);
    await indexerProc.stop("SIGINT", 62000);
    try {
      fs.unlinkSync("/var/run/indexer-standalone/running");
    } catch {
      // ignore
    }
    await nodeProc.stop("SIGINT", 20000);
    await hpcoreProc.stop("SIGINT", 10000);
    statusServer.close();
    log("info", "All services stopped cleanly.");
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

// Only run main() when invoked as a script (allows unit testing exported helpers)
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("[supervisor] Fatal error:", err);
    process.exit(1);
  });
}
