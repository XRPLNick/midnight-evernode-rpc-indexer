export const PROFILE_SPECS = {
  "indexer-only": {
    label: "Indexer-only (points to external Midnight RPC node)",
    minRamMb: 2048,
    minDiskMb: 10240,
    minCpuCores: 1,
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

export function compareSemver(a, b) {
  const pa = String(a || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function extractSubdomainFromImage(image) {
  const m = String(image || "").match(/--subdomain--([a-z0-9-]+?)(?:--|$)/i);
  return m ? m[1] : "";
}

export function applyEvrPanelSubdomain(image, subdomain) {
  const cleanSub = String(subdomain || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "");
  if (!cleanSub) return String(image || "").trim();
  if (/--subdomain--/i.test(image)) return String(image || "").trim();
  return `${String(image || "").trim()}--subdomain--${cleanSub}--proxyssl--false--contract--true`;
}

export function derivePublicSubdomainHost(hostDomain, subdomain) {
  const cleanSub = String(subdomain || "").trim().toLowerCase();
  const host = String(hostDomain || "").trim().toLowerCase();
  if (!cleanSub || !host) return "";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return "";
  const parts = host.split(".").filter(Boolean);
  if (parts.length < 3) return "";
  return `${cleanSub}.${parts.slice(1).join(".")}`;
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

const EVN_PARAM_EVENT_TYPE = "4556520100000000000000000000000000000000000000000000000000000002";
const EVN_PARAM_EVENT_DATA = "4556520100000000000000000000000000000000000000000000000000000003";
const HEX_EXTEND_LEASE = "65766E457874656E644C65617365";
const HEX_EXTEND_SUCCESS = "65766E457874656E6453756363657373";

/**
 * Reconstruct exact on-chain `expiryMoment` per URITokenID from Xahau account_tx history.
 * Links `evnExtendLease` (txHash -> uriTokenId) with host `evnExtendSuccess` (txHash -> UInt32BE expiryMoment).
 */
export function extractOnChainExpiryMap(txEntries) {
  const extendTxToToken = new Map();
  const tokenToExpiry = new Map();

  for (const entry of txEntries || []) {
    const tx = entry?.tx || entry;
    if (!tx || tx.TransactionType !== "Payment" || !Array.isArray(tx.HookParameters)) continue;

    let evType = "";
    let evData = "";
    for (const hp of tx.HookParameters) {
      const name = String(hp?.HookParameter?.HookParameterName || "").toUpperCase();
      const val = String(hp?.HookParameter?.HookParameterValue || "").toUpperCase();
      if (name === EVN_PARAM_EVENT_TYPE) evType = val;
      if (name === EVN_PARAM_EVENT_DATA) evData = val;
    }

    if (evType === HEX_EXTEND_LEASE && evData && tx.hash) {
      extendTxToToken.set(String(tx.hash).toUpperCase(), evData);
    }
  }

  for (const entry of txEntries || []) {
    const tx = entry?.tx || entry;
    if (!tx || tx.TransactionType !== "Payment" || !Array.isArray(tx.HookParameters)) continue;

    let evType = "";
    let refTxHash = "";
    for (const hp of tx.HookParameters) {
      const name = String(hp?.HookParameter?.HookParameterName || "").toUpperCase();
      const val = String(hp?.HookParameter?.HookParameterValue || "").toUpperCase();
      if (name === EVN_PARAM_EVENT_TYPE) evType = val;
      if (name === EVN_PARAM_EVENT_DATA) refTxHash = val;
    }

    if (evType !== HEX_EXTEND_SUCCESS || !refTxHash) continue;
    const uriTokenId = extendTxToToken.get(refTxHash);
    if (!uriTokenId) continue;

    for (const m of tx.Memos || []) {
      const mType = String(m?.Memo?.MemoType || "").toUpperCase();
      const mData = String(m?.Memo?.MemoData || "");
      if (mType === HEX_EXTEND_SUCCESS && mData.length >= 8) {
        const expiryMoment = Buffer.from(mData, "hex").readUInt32BE(0);
        const prev = tokenToExpiry.get(uriTokenId) || 0;
        if (expiryMoment > prev) {
          tokenToExpiry.set(uriTokenId, expiryMoment);
        }
      }
    }
  }

  return tokenToExpiry;
}

/**
 * Filter lease renewer targets by an optional comma-separated list of Evernode host Xahau addresses.
 * When `hostsCsv` is empty, all targets are preserved.
 */
export function filterTargetsByHosts(entries, hostsCsv) {
  const allowed = new Set(
    String(hostsCsv || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  if (allowed.size === 0) return Array.isArray(entries) ? entries.slice() : [];
  return (entries || []).filter((entry) => allowed.has(String(entry?.lease?.hostAddress || "").trim()));
}
