/**
 * HotPocket Control Plane Smart Contract for Midnight RPC + Indexer on Evernode
 *
 * Commands:
 *   - `status`    (read-only, public)    -> Live Midnight sync, resource, and process telemetry
 *   - `logs`      (read-only, owner)     -> Tail recent service logs without SSH access
 *   - `configure` (consensus, owner)     -> Hot-update gateway/node/indexer settings & secrets
 *   - `restart`   (consensus, owner)     -> Gracefully restart all|node|indexer|proxy
 *   - `snapshot`  (consensus, owner)     -> Trigger WAL-safe online SQLite snapshot export
 */

const fs = require("fs");
const path = require("path");

const DATA_ROOT = "/contract/midnight";
const CONTROL_DIR = path.join(DATA_ROOT, "control");
const LOGS_DIR = path.join(DATA_ROOT, "logs");
const CONFIG_FILE = path.join(CONTROL_DIR, "config.json");
const PENDING_SECRETS_FILE = path.join(CONTROL_DIR, "pending-secrets.json");
const RESTART_TRIGGER_FILE = path.join(CONTROL_DIR, "restart.trigger");
const SNAPSHOT_TRIGGER_FILE = path.join(CONTROL_DIR, "snapshot.trigger");
const STATUS_FILE = path.join(DATA_ROOT, "status.json");
const HP_CFG_PATH = "/contract/cfg/hp.cfg";

const ALLOWED_CONFIG_KEYS = new Set([
  "network",
  "cfg_preset",
  "indexer_network_id",
  "enable_node",
  "enable_indexer",
  "gp_tcp_port_1",
  "gp_tcp_port_2",
  "gp_port2_mode",
  "upstream_node_url",
  "node_name",
  "bootnodes",
  "landlock",
  "rust_log",
  "cors_origin",
  "rate_limit_rps",
  "rate_limit_burst",
  "max_conns_per_ip",
  "snapshot_url",
  "snapshot_sha256",
  "node_snapshot_url",
  "node_snapshot_sha256",
  "extra_node_args",
]);

const SECRET_KEYS = new Set([
  "indexer_secret",
  "blockfrost_id",
  "db_sync_url",
  "rpc_api_key",
  "metrics_token",
]);

const ALLOWED_LOG_SERVICES = new Set([
  "midnight-indexer",
  "midnight-node",
  "nginx",
  "nginx-error",
  "nginx-access",
  "hpcore",
]);

function getOwnerPubkey() {
  if (process.env.OWNER_PUBKEY) {
    return process.env.OWNER_PUBKEY.trim().toLowerCase();
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(HP_CFG_PATH, "utf8"));
    const fromEnv = cfg?.contract?.environment?.OWNER_PUBKEY;
    if (fromEnv) return String(fromEnv).trim().toLowerCase();
    if (cfg?.contract?.bin_args && /^[0-9a-fA-F]{64,66}$/.test(String(cfg.contract.bin_args).trim())) {
      return String(cfg.contract.bin_args).trim().toLowerCase();
    }
  } catch {
    // ignore
  }
  return "";
}

function readJsonSafe(p) {
  try {
    if (!fs.existsSync(p)) return {};
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

function writeJsonAtomic(p, obj, mode = 0o660) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode });
  fs.renameSync(tmp, p);
}

function redactSecrets(text) {
  return String(text || "")
    .replace(/(postgresql:\/\/[^:\s]+:)[^@\s]+(@)/gi, "$1***$2")
    .replace(/(project_id=)[^&\s"']+/gi, "$1***")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1***");
}

function tailLogFile(service, maxLines = 40) {
  const safeLines = Math.min(200, Math.max(1, Number(maxLines) || 40));
  const filePath = path.join(LOGS_DIR, `${service}.log`);
  if (!fs.existsSync(filePath)) return [];
  const stat = fs.statSync(filePath);
  const readBytes = Math.min(stat.size, 65536);
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.alloc(readBytes);
  fs.readSync(fd, buf, 0, readBytes, Math.max(0, stat.size - readBytes));
  fs.closeSync(fd);
  return redactSecrets(buf.toString("utf8"))
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-safeLines);
}

function parseContractMessage(msg) {
  const raw = Buffer.isBuffer(msg) || msg instanceof Uint8Array ? Buffer.from(msg).toString("utf8") : msg;
  let parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (typeof parsed === "string") parsed = JSON.parse(parsed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_payload");
  }
  return parsed;
}

const midnightControlContract = async (ctx) => {
  const ownerPubkey = getOwnerPubkey();

  for (const user of ctx.users.list()) {
    const callerKey = String(user.publicKey || "").trim().toLowerCase();
    const isOwner = Boolean(ownerPubkey && callerKey === ownerPubkey);

    for (const input of user.inputs) {
      let req;
      try {
        const rawMsg = typeof ctx.users.read === "function" ? await ctx.users.read(input) : input;
        req = parseContractMessage(rawMsg);
      } catch {
        await user.send({ ok: false, error: "invalid_json" });
        continue;
      }

      const cmd = String(req?.cmd || "status").toLowerCase();

      if (cmd === "status") {
        const status = readJsonSafe(STATUS_FILE);
        await user.send({
          ok: true,
          cmd: "status",
          readonly: Boolean(ctx.readonly),
          ownerRecognized: isOwner,
          status,
        });
        continue;
      }

      if (cmd === "logs") {
        if (!isOwner) {
          await user.send({ ok: false, error: "unauthorized", message: "Owner key required to read logs." });
          continue;
        }
        const service = String(req.service || "midnight-indexer").toLowerCase();
        if (!ALLOWED_LOG_SERVICES.has(service)) {
          await user.send({ ok: false, error: "invalid_service", allowed: [...ALLOWED_LOG_SERVICES] });
          continue;
        }
        await user.send({
          ok: true,
          cmd: "logs",
          service,
          lines: tailLogFile(service, req.lines),
        });
        continue;
      }

      if (ctx.readonly) {
        await user.send({
          ok: false,
          error: "readonly_mode",
          message: `Command '${cmd}' requires a consensus input, not a read request.`,
        });
        continue;
      }

      if (!isOwner) {
        await user.send({
          ok: false,
          error: "unauthorized",
          message: "Only the Evernode instance owner_pubkey may execute admin commands.",
        });
        continue;
      }

      if (cmd === "configure") {
        const incoming = req.config || {};
        if (typeof incoming !== "object" || Array.isArray(incoming)) {
          await user.send({ ok: false, error: "invalid_config" });
          continue;
        }

        const current = readJsonSafe(CONFIG_FILE);
        const updatedPublic = [];
        const pendingSecrets = readJsonSafe(PENDING_SECRETS_FILE);
        const updatedSecrets = [];

        for (const [k, v] of Object.entries(incoming)) {
          if (ALLOWED_CONFIG_KEYS.has(k)) {
            current[k] = v;
            updatedPublic.push(k);
          } else if (SECRET_KEYS.has(k)) {
            pendingSecrets[k] = v;
            updatedSecrets.push(k);
          }
        }

        if (updatedPublic.length > 0) writeJsonAtomic(CONFIG_FILE, current, 0o664);
        if (updatedSecrets.length > 0) writeJsonAtomic(PENDING_SECRETS_FILE, pendingSecrets, 0o660);

        await user.send({
          ok: true,
          cmd: "configure",
          updatedPublic,
          updatedSecrets,
          note: "Supervisor polls every 5s and will hot-reload affected services automatically.",
        });
        continue;
      }

      if (cmd === "restart") {
        const target = String(req.target || "all").toLowerCase();
        if (!["all", "node", "indexer", "proxy", "nginx"].includes(target)) {
          await user.send({ ok: false, error: "invalid_target", allowed: ["all", "node", "indexer", "proxy"] });
          continue;
        }
        fs.mkdirSync(CONTROL_DIR, { recursive: true });
        fs.writeFileSync(RESTART_TRIGGER_FILE, `${target}\n`, { mode: 0o664 });
        await user.send({ ok: true, cmd: "restart", target });
        continue;
      }

      if (cmd === "snapshot") {
        fs.mkdirSync(CONTROL_DIR, { recursive: true });
        fs.writeFileSync(SNAPSHOT_TRIGGER_FILE, `${Date.now()}\n`, { mode: 0o664 });
        await user.send({
          ok: true,
          cmd: "snapshot",
          note: "Online WAL-safe SQLite snapshot queued; check status.lastLocalSnapshot in ~15s.",
        });
        continue;
      }

      await user.send({
        ok: false,
        error: "unknown_command",
        supported: ["status", "logs", "configure", "restart", "snapshot"],
      });
    }
  }
};

if (require.main === module) {
  const HotPocket = require("hotpocket-nodejs-contract");
  const hpc = new HotPocket.Contract();
  hpc.init(midnightControlContract);
}

module.exports = { midnightControlContract, parseContractMessage, redactSecrets };
