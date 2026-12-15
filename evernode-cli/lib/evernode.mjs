import fs from "node:fs";
import path from "node:path";
import evernode from "evernode-js-client";
import HotPocket from "hotpocket-js-client";
export {
  PROFILE_SPECS,
  applyEvrPanelSubdomain,
  compareSemver,
  computePerInstanceSpecs,
  derivePublicSubdomainHost,
  extractOnChainExpiryMap,
  extractSubdomainFromImage,
  filterTargetsByHosts,
  parseArgs,
} from "./helpers.mjs";

export const DEFAULT_LEASE_FILE = path.resolve(process.cwd(), ".evernode-lease.json");
export const DEFAULT_CLUSTER_FILE = path.resolve(process.cwd(), ".evernode-cluster.json");
export const DEFAULT_WALLET_FILE = path.resolve(process.cwd(), ".evernode-mainnet-tenant.json");

export function loadWalletCredentials({ args = {}, allowMissingSecret = false } = {}) {
  let address = String(args["tenant-address"] || process.env.EV_TENANT_ADDRESS || "").trim();
  let secret = String(args["tenant-secret"] || process.env.EV_TENANT_SECRET || "").trim();
  let walletFileUsed = "";

  const candidateFiles = [];
  if (args["wallet-file"]) {
    candidateFiles.push(path.resolve(String(args["wallet-file"])));
  } else if (process.env.EV_WALLET_FILE) {
    candidateFiles.push(path.resolve(process.env.EV_WALLET_FILE));
  } else {
    candidateFiles.push(DEFAULT_WALLET_FILE);
  }

  if (!address || !secret) {
    for (const file of candidateFiles) {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        address = address || String(parsed.address || "").trim();
        secret = secret || String(parsed.secret || "").trim();
        walletFileUsed = file;
        break;
      }
    }
  }

  if (!address || (!allowMissingSecret && !secret)) {
    throw new Error(
      "Missing Evernode tenant credentials. Set EV_TENANT_ADDRESS/EV_TENANT_SECRET or pass --wallet-file <path>."
    );
  }

  return { address, secret, walletFileUsed };
}

export async function initEvernodeNetwork(network = "mainnet", customRippledServer = null) {
  const net = String(network || "mainnet").toLowerCase();
  await evernode.Defaults.useNetwork(net);
  if (customRippledServer) {
    evernode.Defaults.set({ rippledServer: customRippledServer });
  }
  const xrplApi = new evernode.XrplApi();
  evernode.Defaults.set({ xrplApi });
  await xrplApi.connect();
  return { evernode, xrplApi };
}

export async function loadOrCreateHotPocketKeys(existingPrivateKeyHex = "") {
  if (existingPrivateKeyHex && existingPrivateKeyHex.trim()) {
    const keys = await HotPocket.generateKeys(existingPrivateKeyHex.trim());
    return {
      keys,
      publicKeyHex: Buffer.from(keys.publicKey).toString("hex"),
      privateKeyHex: Buffer.from(keys.privateKey).toString("hex"),
    };
  }
  const keys = await HotPocket.generateKeys();
  return {
    keys,
    publicKeyHex: Buffer.from(keys.publicKey).toString("hex"),
    privateKeyHex: Buffer.from(keys.privateKey).toString("hex"),
  };
}

export async function connectHotPocket(serverUrl, keys, { timeoutMs = 15000 } = {}) {
  HotPocket.setLogLevel(1);
  const hpc = await HotPocket.createClient([serverUrl], keys, {
    protocol: HotPocket.protocols.json,
    connectionTimeoutMs: timeoutMs,
  });
  const connected = await hpc.connect();
  if (!connected) {
    throw new Error(`Failed to connect to HotPocket instance at ${serverUrl}`);
  }
  return hpc;
}

export async function sendConsensusCommand(hpc, payload, timeoutMs = 30000) {
  return new Promise(async (resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for HotPocket contract output after ${timeoutMs}ms`));
    }, timeoutMs);

    const onOutput = (r) => {
      if (r.outputs && r.outputs.length > 0) {
        clearTimeout(timer);
        hpc.removeListener?.(HotPocket.events.contractOutput, onOutput);
        resolve(r.outputs[r.outputs.length - 1]);
      }
    };

    hpc.on(HotPocket.events.contractOutput, onOutput);

    try {
      const input = await hpc.submitContractInput(JSON.stringify(payload));
      const status = await input.submissionStatus;
      if (status?.status !== "accepted") {
        clearTimeout(timer);
        reject(new Error(`HotPocket input rejected: ${JSON.stringify(status)}`));
      }
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

export function saveLeaseState(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore
  }
}

export function loadLeaseState(filePath = DEFAULT_LEASE_FILE) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Lease state file not found: ${filePath}. Run deploy-evernode.mjs first or pass --lease-file.`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function saveClusterState(filePath, data) {
  saveLeaseState(filePath, data);
}

export function loadClusterState(filePath = DEFAULT_CLUSTER_FILE) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Cluster state file not found: ${filePath}. Run deploy-cluster.mjs first or pass --cluster-file.`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}
