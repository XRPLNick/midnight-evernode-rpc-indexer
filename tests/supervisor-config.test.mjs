import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
const require = createRequire(import.meta.url);
const { midnightControlContract, parseContractMessage, redactSecrets } = require("../contract/index.js");
import {
  isRetryableStatus,
  parseOrigins,
  verifyEdgeApiKey,
} from "../cloudflare-failover-worker/src/index.mjs";
import { generateNginxConfig } from "../container/nginx-conf.mjs";
import {
  formatPrometheusMetrics,
  mergeRuntimeConfig,
  parseBool,
  parseEnvVarsFile,
  resolveNetworkPreset,
} from "../container/supervisor.mjs";
import {
  applyEvrPanelSubdomain,
  compareSemver,
  derivePublicSubdomainHost,
  extractOnChainExpiryMap,
  extractSubdomainFromImage,
  filterTargetsByHosts,
} from "../evernode-cli/lib/helpers.mjs";

test("parseBool handles strings, booleans, and fallbacks", () => {
  assert.equal(parseBool("true", false), true);
  assert.equal(parseBool("1", false), true);
  assert.equal(parseBool("false", true), false);
  assert.equal(parseBool("0", true), false);
  assert.equal(parseBool("", true), true);
  assert.equal(parseBool(undefined, false), false);
});

test("resolveNetworkPreset maps dev/undeployed/preview/preprod/mainnet accurately", () => {
  assert.deepEqual(resolveNetworkPreset("dev"), {
    cfgPreset: "dev",
    indexerNetworkId: "undeployed",
    needsDbSync: false,
  });
  assert.deepEqual(resolveNetworkPreset("preprod"), {
    cfgPreset: "preprod",
    indexerNetworkId: "preprod",
    needsDbSync: true,
  });
  assert.deepEqual(resolveNetworkPreset("preview"), {
    cfgPreset: "preview",
    indexerNetworkId: "preview",
    needsDbSync: true,
  });
  assert.deepEqual(resolveNetworkPreset("mainnet"), {
    cfgPreset: "mainnet",
    indexerNetworkId: "mainnet",
    needsDbSync: true,
  });
});

test("mergeRuntimeConfig enforces precedence: controlCfg > hp.cfg > env > defaults", () => {
  const cfg = mergeRuntimeConfig({
    env: {
      MIDNIGHT_NETWORK: "dev",
      GP_TCP_PORT_1: "18088",
      GP_TCP_PORT_2: "19944",
      RATE_LIMIT_RPS: "15",
    },
    hpCfg: {
      contract: {
        environment: {
          MIDNIGHT_NETWORK: "preview",
          GP_TCP_PORT_1: "36525",
          INDEXER_SNAPSHOT_URL: "https://cdn.example.com/snap.tar.zst",
        },
      },
    },
    controlCfg: {
      network: "preprod",
      gp_tcp_port_1: 36527,
      gp_tcp_port_2: 36528,
      gp_port2_mode: "p2p",
      rate_limit_rps: 45,
      rate_limit_burst: 90,
      max_conns_per_ip: 60,
      bootnodes: "/dns/boot1/tcp/30333/ws/p2p/abc, /dns/boot2/tcp/30333/ws/p2p/def",
    },
  });

  assert.equal(cfg.network, "preprod");
  assert.equal(cfg.cfgPreset, "preprod");
  assert.equal(cfg.indexerNetworkId, "preprod");
  assert.equal(cfg.needsDbSync, true);
  assert.equal(cfg.gpTcpPort1, 36527);
  assert.equal(cfg.gpTcpPort2, 36528);
  assert.equal(cfg.gpPort2Mode, "p2p");
  assert.equal(cfg.rateLimitRps, 45);
  assert.equal(cfg.rateLimitBurst, 90);
  assert.equal(cfg.maxConnsPerIp, 60);
  assert.equal(cfg.snapshotUrl, "https://cdn.example.com/snap.tar.zst");
  assert.deepEqual(cfg.bootnodes, ["/dns/boot1/tcp/30333/ws/p2p/abc", "/dns/boot2/tcp/30333/ws/p2p/def"]);
});

test("mergeRuntimeConfig preserves external upstreamNodeUrl in indexer-only mode", () => {
  const cfg = mergeRuntimeConfig({
    env: {
      MIDNIGHT_NETWORK: "preprod",
      ENABLE_NODE: "false",
      UPSTREAM_NODE_URL: "wss://rpc.preprod.example.com",
    },
  });

  assert.equal(cfg.enableNode, false);
  assert.equal(cfg.upstreamNodeUrl, "wss://rpc.preprod.example.com");
});

test("generateNginxConfig emits dual-port gateway, rate/conn limits, security headers, and API-key/metrics auth", () => {
  const conf = generateNginxConfig({
    gpTcpPort1: 36525,
    gpTcpPort2: 36526,
    gpPort2Mode: "rpc",
    enableNode: true,
    rpcApiKey: "secret-key-123",
    metricsToken: "prom-token-456",
    rateLimitRps: 25,
    rateLimitBurst: 50,
    maxConnsPerIp: 35,
  });

  assert.match(conf, /listen 0\.0\.0\.0:36525;/);
  assert.match(conf, /listen 0\.0\.0\.0:36526;/);
  assert.match(conf, /limit_req_zone \$binary_remote_addr zone=midnight_api:10m rate=25r\/s;/);
  assert.match(conf, /limit_conn_zone \$binary_remote_addr zone=midnight_conn:10m;/);
  assert.match(conf, /limit_req zone=midnight_api burst=50 nodelay;/);
  assert.match(conf, /limit_conn midnight_conn 35;/);
  assert.match(conf, /X-Content-Type-Options "nosniff" always;/);
  assert.match(conf, /proxy_pass http:\/\/midnight_indexer_api;/);
  assert.match(conf, /proxy_pass http:\/\/midnight_node_rpc;/);
  assert.match(conf, /proxy_pass http:\/\/supervisor_status\/metrics;/);
  assert.match(conf, /\$http_x_api_key = "secret-key-123"/);
  assert.match(conf, /\$http_authorization = "Bearer prom-token-456"/);
});

test("generateNginxConfig leaves gpTcpPort2 unbound in p2p mode so midnight-node can bind it", () => {
  const conf = generateNginxConfig({
    gpTcpPort1: 36525,
    gpTcpPort2: 36526,
    gpPort2Mode: "p2p",
    enableNode: true,
  });

  assert.match(conf, /listen 0\.0\.0\.0:36525;/);
  assert.doesNotMatch(conf, /listen 0\.0\.0\.0:36526;/);
});

test("generateNginxConfig proxies /rpc and port 2 to external HTTPS/WSS node in indexer-only mode", () => {
  const conf = generateNginxConfig({
    gpTcpPort1: 36525,
    gpTcpPort2: 36526,
    gpPort2Mode: "rpc",
    enableNode: false,
    upstreamNodeUrl: "wss://rpc.preview.midnight.network",
  });

  assert.match(conf, /listen 0\.0\.0\.0:36525;/);
  assert.match(conf, /listen 0\.0\.0\.0:36526;/);
  assert.match(conf, /proxy_pass https:\/\/rpc\.preview\.midnight\.network\/;/);
  assert.match(conf, /proxy_ssl_server_name on;/);
  assert.match(conf, /proxy_set_header Host rpc\.preview\.midnight\.network;/);
});

test("parseEnvVarsFile and mergeRuntimeConfig auto-detect Sashimono env.vars GP ports", () => {
  const sashiVars = parseEnvVarsFile(`
HOST_DOMAIN_ADDRESS=evernode5.zerp.network
EXTERNAL_GPTCP1_PORT=30531
INTERNAL_GPTCP1_PORT=30531
EXTERNAL_GPTCP2_PORT=30532
INTERNAL_GPTCP2_PORT=30532
`);
  const cfg = mergeRuntimeConfig({ env: {}, hpCfg: {}, controlCfg: {}, sashiVars });
  assert.equal(cfg.gpTcpPort1, 30531);
  assert.equal(cfg.gpTcpPort2, 30532);
});

test("generateNginxConfig disables /rpc cleanly in indexer-only mode without upstream URL", () => {
  const conf = generateNginxConfig({
    gpTcpPort1: 36525,
    gpTcpPort2: 36526,
    gpPort2Mode: "rpc",
    enableNode: false,
    upstreamNodeUrl: "",
  });

  assert.match(conf, /local_node_disabled/);
  assert.doesNotMatch(conf, /listen 0\.0\.0\.0:36526;/);
});

test("formatPrometheusMetrics renders valid Prometheus exposition metrics", () => {
  const out = formatPrometheusMetrics({
    healthy: true,
    uptimeSeconds: 420,
    indexer: { live: true, ready: false, latestBlock: { height: 1234 } },
    node: { reachable: false, bestBlockNumber: 0, peers: 0 },
    resources: { diskUsedBytes: 104857600, diskQuotaBytes: 10737418240, memoryUsedBytes: 536870912 },
    processes: { nginx: { restartCount: 0 }, midnightIndexer: { restartCount: 1 } },
  });

  assert.match(out, /midnight_evernode_up 1/);
  assert.match(out, /midnight_indexer_height 1234/);
  assert.match(out, /midnight_disk_used_bytes 104857600/);
  assert.match(out, /midnight_memory_used_bytes 536870912/);
  assert.match(out, /midnight_process_restarts_total\{process="midnightIndexer"\} 1/);
});

test("Evernode CLI semver and evrPanel subdomain helpers work accurately", () => {
  assert.equal(compareSemver("1.0.1", "1.0.0"), 1);
  assert.equal(compareSemver("1.0.1", "1.0.1"), 0);
  assert.equal(compareSemver("0.9.9", "1.0.1"), -1);

  const tagged = applyEvrPanelSubdomain("ghcr.io/xrplnick/midnight:indexer-only", "midnight");
  assert.equal(tagged, "ghcr.io/xrplnick/midnight:indexer-only--subdomain--midnight--proxyssl--false--contract--true");
  assert.equal(extractSubdomainFromImage(tagged), "midnight");
  assert.equal(derivePublicSubdomainHost("takeme1.runonevernode.cloud", "midnight"), "midnight.runonevernode.cloud");
  assert.equal(derivePublicSubdomainHost("54.39.107.167", "midnight"), "");
});

test("Cloudflare failover worker parses origins, detects retryable statuses, and verifies API keys in constant time", async () => {
  assert.deepEqual(parseOrigins("https://a.example.com/, https://b.example.com , invalid-url"), [
    "https://a.example.com",
    "https://b.example.com",
  ]);
  assert.equal(isRetryableStatus(502), true);
  assert.equal(isRetryableStatus(503), true);
  assert.equal(isRetryableStatus(200), false);
  assert.equal(isRetryableStatus(400), false);

  assert.equal(await verifyEdgeApiKey("super-secret", "super-secret"), true);
  assert.equal(await verifyEdgeApiKey("wrong-secret", "super-secret"), false);
  assert.equal(await verifyEdgeApiKey("", "super-secret"), false);
  assert.equal(await verifyEdgeApiKey("", ""), true);
});

test("HotPocket contract parses Buffer, Uint8Array, string, and double-encoded JSON inputs and redacts secrets", () => {
  assert.deepEqual(parseContractMessage(Buffer.from('{"cmd":"logs","service":"midnight-indexer","lines":10}')), {
    cmd: "logs",
    service: "midnight-indexer",
    lines: 10,
  });
  assert.deepEqual(parseContractMessage(new TextEncoder().encode('{"cmd":"snapshot"}')), { cmd: "snapshot" });
  assert.deepEqual(parseContractMessage(JSON.stringify('{"cmd":"restart","target":"proxy"}')), {
    cmd: "restart",
    target: "proxy",
  });
  assert.equal(
    redactSecrets("connecting to postgresql://admin:topsecret@db.internal:5432/cexplorer Authorization: Bearer abc.123"),
    "connecting to postgresql://admin:***@db.internal:5432/cexplorer Authorization: Bearer ***"
  );
});

test("midnightControlContract reads HotPocket [offset,size] inputs via ctx.users.read()", async () => {
  const sent = [];
  const prevOwner = process.env.OWNER_PUBKEY;
  process.env.OWNER_PUBKEY = "ed1234";
  try {
    const payloads = [Buffer.from('{"cmd":"logs","service":"invalid-svc"}')];
    const mockCtx = {
      readonly: true,
      users: {
        list: () => [
          {
            publicKey: "ed1234",
            inputs: [[0, payloads[0].length]],
            send: async (obj) => sent.push(obj),
          },
        ],
        read: async ([offset, size]) => payloads[0].subarray(offset, offset + size),
      },
    };
    await midnightControlContract(mockCtx);
  } finally {
    if (prevOwner === undefined) delete process.env.OWNER_PUBKEY;
    else process.env.OWNER_PUBKEY = prevOwner;
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ok, false);
  assert.equal(sent[0].error, "invalid_service");
});

test("extractOnChainExpiryMap links evnExtendLease and evnExtendSuccess HookParameters to UInt32BE expiryMoment", () => {
  const EV_TYPE = "4556520100000000000000000000000000000000000000000000000000000002";
  const EV_DATA = "4556520100000000000000000000000000000000000000000000000000000003";
  const txs = [
    {
      tx: {
        TransactionType: "Payment",
        hash: "2F3E6EC996AD01E971D76FCDFDDF953BE6120F72E9D9E4221BC86CFE3832B7BE",
        HookParameters: [
          { HookParameter: { HookParameterName: EV_TYPE, HookParameterValue: "65766E457874656E644C65617365" } },
          { HookParameter: { HookParameterName: EV_DATA, HookParameterValue: "DC501FFB4A8EF3C40E8D3883D0E7397D1767BF0C035A3E81745814A793D039D6" } },
        ],
      },
    },
    {
      tx: {
        TransactionType: "Payment",
        hash: "445642A2AF46A764D5018937335C953A01E93D6CAC011CAC0D57D508C75C7B43",
        HookParameters: [
          { HookParameter: { HookParameterName: EV_TYPE, HookParameterValue: "65766E457874656E6453756363657373" } },
          { HookParameter: { HookParameterName: EV_DATA, HookParameterValue: "2F3E6EC996AD01E971D76FCDFDDF953BE6120F72E9D9E4221BC86CFE3832B7BE" } },
        ],
        Memos: [
          {
            Memo: {
              MemoType: "65766E457874656E6453756363657373",
              MemoData: "000066DF",
            },
          },
        ],
      },
    },
  ];

  const map = extractOnChainExpiryMap(txs);
  assert.equal(map.get("DC501FFB4A8EF3C40E8D3883D0E7397D1767BF0C035A3E81745814A793D039D6"), 26335);
});

test("filterTargetsByHosts scopes --on-chain renewals to specified Evernode hosts", () => {
  const entries = [
    { label: "takeme1.runonevernode.cloud", lease: { hostAddress: "rL4XSvxfcLRtTCEVQAk4Gbs24Lr3mrmuuP" } },
    { label: "mesh-host-1.example.com", lease: { hostAddress: "rSomeOtherHostAddress1111111111111" } },
  ];
  assert.equal(filterTargetsByHosts(entries, "").length, 2);
  const scoped = filterTargetsByHosts(entries, "rL4XSvxfcLRtTCEVQAk4Gbs24Lr3mrmuuP");
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].label, "takeme1.runonevernode.cloud");
});
