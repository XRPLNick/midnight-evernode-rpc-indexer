/**
 * HotPocket Control Plane Smart Contract for Midnight RPC + Indexer on Evernode
 *
 * Design notes for HotPocket determinism:
 *   - `status` is served in READ-ONLY mode (`ctx.readonly === true`) so clients can inspect
 *     real-time Midnight sync status without entering HotPocket consensus rounds.
 *   - `configure` and `restart` are owner-authenticated consensus commands. Only the
 *     Evernode instance owner (`owner_pubkey`, read from /contract/cfg/hp.cfg or
 *     OWNER_PUBKEY env) is permitted to mutate runtime config or trigger service restarts.
 *   - Secrets (`indexer_secret`, `blockfrost_id`, `db_sync_url`, `rpc_api_key`) are routed
 *     to `/contract/midnight/control/pending-secrets.json` which `supervisor.mjs` immediately
 *     moves into mode-0600 `/contract/midnight/secrets/` and deletes.
 */

const fs = require("fs");
const path = require("path");
const HotPocket = require("hotpocket-nodejs-contract");

const DATA_ROOT = "/contract/midnight";
const CONTROL_DIR = path.join(DATA_ROOT, "control");
const CONFIG_FILE = path.join(CONTROL_DIR, "config.json");
const PENDING_SECRETS_FILE = path.join(CONTROL_DIR, "pending-secrets.json");
const RESTART_TRIGGER_FILE = path.join(CONTROL_DIR, "restart.trigger");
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
  "extra_node_args",
]);

const SECRET_KEYS = new Set([
  "indexer_secret",
  "blockfrost_id",
  "db_sync_url",
  "rpc_api_key",
]);

function getOwnerPubkey() {
  if (process.env.OWNER_PUBKEY) {
    return process.env.OWNER_PUBKEY.trim().toLowerCase();
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(HP_CFG_PATH, "utf8"));
    const fromEnv = cfg?.contract?.environment?.OWNER_PUBKEY;
    if (fromEnv) return String(fromEnv).trim().toLowerCase();
    // Sashimono writes owner_pubkey into bin_args during create_contract()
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

const midnightControlContract = async (ctx) => {
  const ownerPubkey = getOwnerPubkey();

  for (const user of ctx.users.list()) {
    const callerKey = String(user.publicKey || "").trim().toLowerCase();
    const isOwner = Boolean(ownerPubkey && callerKey === ownerPubkey);

    for (const msg of user.inputs) {
      let req;
      try {
        req = typeof msg === "string" ? JSON.parse(msg) : msg;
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

        if (updatedPublic.length > 0) {
          writeJsonAtomic(CONFIG_FILE, current, 0o664);
        }
        if (updatedSecrets.length > 0) {
          writeJsonAtomic(PENDING_SECRETS_FILE, pendingSecrets, 0o660);
        }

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

      await user.send({
        ok: false,
        error: "unknown_command",
        supported: ["status", "configure", "restart"],
      });
    }
  }
};

const hpc = new HotPocket.Contract();
hpc.init(midnightControlContract);
