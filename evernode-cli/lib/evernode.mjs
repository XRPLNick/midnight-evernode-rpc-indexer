import fs from "node:fs";
import path from "node:path";
import evernode from "evernode-js-client";
import HotPocket from "hotpocket-js-client";

export const DEFAULT_LEASE_FILE = path.resolve(process.cwd(), ".evernode-lease.json");

export const PROFILE_SPECS = {
  "indexer-only": {
    label: "Indexer-only (points to external Midnight RPC node)",
    minRamMb: 2048,
    minDiskMb: 10240,
    minCpuCores: 2,
  },
  dev: {
    label: "Self-contained Midnight Devnet (Node + Indexer)",
    minRamMb: 4096,
    minDiskMb: 10240,
    minCpuCores: 2,
  },
  preprod: {
    label: "Midnight Preprod / Preview Archive RPC + Indexer",
    minRamMb: 16384,
    minDiskMb: 40960,
    minCpuCores: 4,
  },
  preview: {
    label: "Midnight Preview Archive RPC + Indexer",
    minRamMb: 16384,
    minDiskMb: 40960,
    minCpuCores: 4,
  },
  mainnet: {
    label: "Midnight Mainnet Archive RPC + Indexer (dedicated high-spec host)",
    minRamMb: 32768,
    minDiskMb: 327680,
    minCpuCores: 4,
  },
};

export function parseArgs(argv) {
  const args = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        args[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (!next || next.startsWith("--")) {
          args[key] = true;
        } else {
          args[key] = next;
          i++;
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { args, positional };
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

export function computePerInstanceSpecs(host) {
  const maxInstances = Math.max(1, Number(host.maxInstances || 1));
  const activeInstances = Number(host.activeInstances || 0);
  const availableSlots = Math.max(0, maxInstances - activeInstances);
  const totalRamMb = Number(host.ramMb || 0);
  const totalDiskMb = Number(host.diskMb || 0);
  const totalCpuCount = Number(host.cpuCount || 0);

  return {
    maxInstances,
    activeInstances,
    availableSlots,
    ramPerInstanceMb: Math.floor(totalRamMb / maxInstances),
    diskPerInstanceMb: Math.floor(totalDiskMb / maxInstances),
    cpuPerInstance: Number((totalCpuCount / maxInstances).toFixed(2)),
    leaseAmountEvr: Number(host.leaseAmount || 0),
    reputation: Number(host.hostReputation || 0),
  };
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
