import assert from "node:assert/strict";
import test from "node:test";
import { generateNginxConfig } from "../container/nginx-conf.mjs";
import { mergeRuntimeConfig, parseBool, parseEnvVarsFile, resolveNetworkPreset } from "../container/supervisor.mjs";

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
    },
    hpCfg: {
      contract: {
        environment: {
          MIDNIGHT_NETWORK: "preview",
          GP_TCP_PORT_1: "36525",
        },
      },
    },
    controlCfg: {
      network: "preprod",
      gp_tcp_port_1: 36527,
      gp_tcp_port_2: 36528,
      gp_port2_mode: "p2p",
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

test("generateNginxConfig emits dual-port gateway in rpc mode and optional API-key guard", () => {
  const conf = generateNginxConfig({
    gpTcpPort1: 36525,
    gpTcpPort2: 36526,
    gpPort2Mode: "rpc",
    enableNode: true,
    rpcApiKey: "secret-key-123",
  });

  assert.match(conf, /listen 0\.0\.0\.0:36525;/);
  assert.match(conf, /listen 0\.0\.0\.0:36526;/);
  assert.match(conf, /proxy_pass http:\/\/midnight_indexer_api;/);
  assert.match(conf, /proxy_pass http:\/\/midnight_node_rpc;/);
  assert.match(conf, /\$http_x_api_key = "secret-key-123"/);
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
